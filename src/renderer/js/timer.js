// Countdown timer: one shared engine for the whole app, drawn as a video source ("Countdown timer").
// Ported from the Cue Countdown app (Speaker Timer Live): same modes, warning colours, overtime,
// presenter messages and progress bar. Its controls live in View > Countdown Timer.

export const MAX_SECONDS = 99 * 3600 + 59 * 60 + 59;
export const NEON = '#39ff14';

export function defaultTimerSettings() {
  return {
    presets: [300, 600, 900, 1200, 1500, 1800, 2700, 3600, 5400],
    bar: true, clock: true, hideHours: true, clock12: false,
    transparent: false, bg: '#000000',
    amber: 120, red: 30, over: 'count',          // over: 'count' keeps counting past zero, 'stop' halts at 00:00
    set: 600, mode: 'timer',                     // mode: timer | clock | tp (test pattern) | black
    colors: {
      timer: NEON, amber: '#ffb000', red: '#ff2d2d', over: '#ff2d2d', label: '#ff2d2d', clock: '#ffffff',
      corner: '#bfc8cc', bar: NEON, track: '#222222', msgBox: '#ffffff', msgText: '#000000',
    },
  };
}

// Fills in anything missing so older saved settings keep working.
export function normalizeTimerSettings(s) {
  const d = defaultTimerSettings();
  const o = { ...d, ...(s || {}), colors: { ...d.colors, ...((s && s.colors) || {}) } };
  o.presets = Array.from({ length: 9 }, (_, i) => clampSeconds(Array.isArray(o.presets) ? o.presets[i] : d.presets[i], d.presets[i]));
  o.over = o.over === 'stop' ? 'stop' : 'count';
  if (!['timer', 'clock', 'tp', 'black'].includes(o.mode)) o.mode = 'timer';
  o.set = clampSeconds(o.set, d.set);
  o.amber = clampSeconds(o.amber, d.amber); o.red = clampSeconds(o.red, d.red);
  return o;
}

function clampSeconds(v, fallback) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.max(0, Math.min(MAX_SECONDS, n)) : fallback;
}

const pad2 = (n) => String(n).padStart(2, '0');

export function hms(sec, hideHours) {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return hideHours && h === 0 ? `${pad2(m)}:${pad2(s)}` : `${pad2(h)}:${pad2(m)}:${pad2(s)}`;
}

// Accepts "ss", "mm:ss" or "hh:mm:ss". Returns null when it isn't a time.
export function parseHMS(text) {
  const t = String(text ?? '').trim();
  if (!t) return null;
  const parts = t.split(':');
  if (parts.length > 3) return null;
  const vals = [0, 0, 0];
  const off = 3 - parts.length;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i].trim();
    if (p === '') continue;
    if (!/^\d+$/.test(p)) return null;
    vals[off + i] = parseInt(p, 10);
  }
  return Math.min(MAX_SECONDS, vals[0] * 3600 + vals[1] * 60 + vals[2]);
}

export function clockParts(date, secs, h12) {
  const mm = pad2(date.getMinutes()), ss = pad2(date.getSeconds());
  if (!h12) return { digits: `${pad2(date.getHours())}:${mm}${secs ? ':' + ss : ''}`, ampm: '' };
  const h = date.getHours() % 12 || 12;
  return { digits: `${h}:${mm}${secs ? ':' + ss : ''}`, ampm: date.getHours() >= 12 ? 'PM' : 'AM' };
}

export const ST = { NORMAL: 0, AMBER: 1, RED: 2, OVER: 3 };

// ---------- the timer engine (all times in milliseconds) ----------
export class TimerEngine {
  constructor(now = () => Date.now()) {
    this.now = now;
    this.total = 0; this.rem = 0; this.running = false;
    this.endAt = 0; this.elapsed = 0; this.lastStart = 0;
    this.onChange = null;
  }
  _changed() { if (this.onChange) this.onChange(); }
  get countUp() { return this.total === 0; }
  remaining() { return this.running ? this.endAt - this.now() : this.rem; }
  elapsedMs() { return this.running ? this.elapsed + (this.now() - this.lastStart) : this.elapsed; }

  load(sec) {
    this.total = sec * 1000; this.rem = this.total; this.running = false; this.elapsed = 0;
    this._changed();
  }
  toggle(stopAtZero) {
    const now = this.now();
    if (this.running) {
      this.rem = this.endAt - now; this.elapsed += now - this.lastStart; this.running = false;
    } else {
      if (stopAtZero && this.rem <= 0 && !this.countUp) return;
      this.endAt = now + this.rem; this.lastStart = now; this.running = true;
    }
    this._changed();
  }
  jog(sec) {
    const d = sec * 1000;
    if (!this.countUp) this.total = Math.max(0, this.total + d);
    if (this.running) this.endAt += d; else this.rem += d;
    this._changed();
  }
  // Halts a countdown exactly at zero.
  stopAtZero() {
    const now = this.now();
    this.elapsed += now - this.lastStart; this.rem = 0; this.running = false;
    this._changed();
  }

  // What the timer shows right now.
  display(s) {
    const r = this.remaining();
    if (this.countUp) {
      const secs = Math.floor(-r / 1000);
      return { digits: hms(secs, s.hideHours), label: '', state: ST.NORMAL, secs };
    }
    if (r > 0) {
      const secs = Math.ceil(r / 1000);               // shows 00:01 until it really reaches zero
      const state = secs <= s.red ? ST.RED : secs <= s.amber ? ST.AMBER : ST.NORMAL;
      return { digits: hms(secs, s.hideHours), label: '', state, secs };
    }
    const secs = Math.floor(-r / 1000);
    if (secs === 0) return { digits: hms(0, s.hideHours), label: '', state: ST.RED, secs: 0 };
    return { digits: hms(secs, s.hideHours), label: 'OVERTIME', state: ST.OVER, secs };
  }
}

// Everything the picture needs for one instant. Comparable via key(), so a still picture isn't redrawn.
export function buildFrame(engine, s, msg, msgSentAt, date, nowMs) {
  const d = engine.display(s);
  let permille = 0;
  if (s.bar && !engine.countUp && engine.total > 0) {
    permille = Math.round(Math.max(0, Math.min(1, engine.remaining() / engine.total)) * 1000);
  }
  let inv = false;
  if (msg) {
    const since = nowMs - msgSentAt;
    if (since < 3000 && Math.floor(since / 250) % 2 === 1) inv = true;    // flashes for 3 s, then stays
  }
  const tod = clockParts(date, true, s.clock12);
  return {
    mode: s.mode, digits: d.digits, label: d.label, state: d.state, permille,
    showBar: s.bar && !engine.countUp, showClock: s.clock,
    clock: clockParts(date, false, s.clock12), tod: tod.digits, ampm: tod.ampm,
    msg: msg || '', inv,
  };
}
export const frameKey = (f, s, w, h) => JSON.stringify([f, s.colors, s.bg, s.transparent, w, h]);

// ---------- drawing ----------
const FONT_NUM = '"Segoe UI", "SF Pro Display", "Helvetica Neue", Arial, sans-serif';
const FONT_UI = '"Segoe UI", "SF Pro Text", "Helvetica Neue", Arial, sans-serif';

// Digits sit in fixed-width cells so the timer doesn't jitter as numbers change.
function cells(g, text, em, weight = 600) {
  g.font = `${weight} ${em}px ${FONT_NUM}`;
  let dw = 0;
  for (const ch of '0123456789') dw = Math.max(dw, g.measureText(ch).width);
  const cw = g.measureText(':').width;
  let total = 0;
  for (const ch of text) total += ch === ':' ? cw : dw;
  return { dw, cw, total };
}
function drawDigits(g, text, cx, baseline, em, color, weight = 600) {
  const { dw, cw, total } = cells(g, text, em, weight);
  let x = cx - total / 2;
  g.fillStyle = color; g.textAlign = 'center'; g.textBaseline = 'alphabetic';
  for (const ch of text) {
    const w = ch === ':' ? cw : dw;
    g.fillText(ch, x + w / 2, baseline);
    x += w;
  }
  g.textAlign = 'left';
}
function fitDigits(g, text, maxW, maxH) {
  const ref = 200;
  const { total } = cells(g, text, ref);
  const byW = total ? (maxW * ref) / total : ref;
  return Math.max(8, Math.min(byW, maxH / 0.72));
}
function wrapLines(g, text, maxW) {
  const lines = [];
  for (const para of String(text).split('\n')) {
    let cur = '';
    for (const word of para.split(/\s+/)) {
      const t = cur ? `${cur} ${word}` : word;
      if (cur && g.measureText(t).width > maxW) { lines.push(cur); cur = word; } else cur = t;
    }
    lines.push(cur);
  }
  return lines;
}
function roundRect(g, x, y, w, h, r) {
  g.beginPath();
  if (g.roundRect) g.roundRect(x, y, w, h, r); else g.rect(x, y, w, h);
}

function drawTestPattern(g, W, H) {
  g.fillStyle = '#222222'; g.fillRect(0, 0, W, H);
  const bars = ['#c0c0c0', '#c0c000', '#00c0c0', '#00c000', '#c000c0', '#c00000', '#0000c0'];
  const low = ['#0000c0', '#111111', '#c000c0', '#111111', '#00c0c0', '#111111', '#c0c0c0'];
  const y1 = H * 0.62, y2 = H * 0.7;
  for (let i = 0; i < 7; i++) {
    const x0 = (W * i) / 7, x1 = (W * (i + 1)) / 7;
    g.fillStyle = bars[i]; g.fillRect(x0, 0, x1 - x0 + 1, y1);
    g.fillStyle = low[i]; g.fillRect(x0, y1, x1 - x0 + 1, y2 - y1);
  }
  for (let i = 0; i < 64; i++) {
    const v = Math.round((i * 255) / 63);
    g.fillStyle = `rgb(${v},${v},${v})`;
    g.fillRect((W * i) / 64, y2, W / 64 + 1, H - y2);
  }
  g.strokeStyle = 'rgba(255,255,255,0.5)'; g.lineWidth = Math.max(1, Math.min(W, H) / 400);
  g.strokeRect(0, 0, W, H);
  g.fillStyle = '#fff'; g.font = `600 ${Math.round(Math.min(W, H) * 0.06)}px ${FONT_UI}`; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(`${W} × ${H}`, W / 2, H * 0.35); g.textAlign = 'left';
}

// Draws one frame onto a W×H canvas context.
export function drawTimer(g, W, H, f, s) {
  g.save();
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.clearRect(0, 0, W, H);
  if (f.mode === 'tp') { drawTestPattern(g, W, H); g.restore(); return; }
  if (!s.transparent) { g.fillStyle = s.bg; g.fillRect(0, 0, W, H); }
  if (f.mode === 'black') { if (s.transparent) { g.fillStyle = '#000'; g.fillRect(0, 0, W, H); } g.restore(); return; }
  const C = s.colors;
  const m = Math.min(W, H), mi = (v) => v * m;
  let top = 0, bottom = H;

  if (f.mode === 'timer') {
    if (f.showBar) {
      const bh = Math.max(2, mi(0.024));
      g.fillStyle = C.track; g.fillRect(0, H - bh, W, bh);
      g.fillStyle = f.state === ST.AMBER ? C.amber : f.state === ST.RED ? C.red : f.state === ST.OVER ? C.over : C.bar;
      g.fillRect(0, H - bh, (W * f.permille) / 1000, bh);
      bottom = H - bh;
    }
    if (f.showClock) {
      g.font = `400 ${mi(0.07)}px ${FONT_NUM}`; g.fillStyle = C.corner; g.textAlign = 'right'; g.textBaseline = 'middle';
      const t = f.clock.ampm ? `${f.clock.digits} ${f.clock.ampm}` : f.clock.digits;
      g.fillText(t, W - mi(0.04), mi(0.03) + mi(0.045)); g.textAlign = 'left';
    }
    top += mi(0.12);
  }

  if (f.msg) {
    const fpx = mi(0.075), pad = mi(0.03);
    g.font = `600 ${fpx}px ${FONT_UI}`;
    const maxW = W - 2 * mi(0.04) - 2 * pad;
    let lines = wrapLines(g, f.msg, maxW);
    const lh = fpx * 1.2, maxLines = Math.max(1, Math.floor((H * 0.45 - 2 * pad) / lh));
    if (lines.length > maxLines) { lines = lines.slice(0, maxLines); lines[maxLines - 1] += '…'; }
    const th = lines.length * lh;
    const bx = mi(0.04), bw = W - 2 * mi(0.04), bh = th + 2 * pad, by = bottom - mi(0.03) - bh;
    let bg = C.msgBox, fg = C.msgText;
    if (f.inv) {
      bg = C.msgText; fg = C.msgBox;
      g.fillStyle = bg; g.fillRect(bx, by, bw, bh);
      g.strokeStyle = fg; g.lineWidth = Math.max(1, mi(0.004)); g.strokeRect(bx, by, bw, bh);
    } else {
      g.fillStyle = bg; roundRect(g, bx, by, bw, bh, mi(0.02)); g.fill();
    }
    g.fillStyle = fg; g.textAlign = 'center'; g.textBaseline = 'middle';
    lines.forEach((line, i) => g.fillText(line, W / 2, by + pad + lh * i + lh / 2));
    g.textAlign = 'left';
    bottom = by - mi(0.02);
  }

  let digits, color = C.timer;
  if (f.mode === 'timer') {
    digits = f.digits;
    color = f.state === ST.AMBER ? C.amber : f.state === ST.RED ? C.red : f.state === ST.OVER ? C.over : C.timer;
  } else if (f.mode === 'clock') {
    digits = f.tod; color = C.clock;
  } else { g.restore(); return; }
  const regionH = bottom - top;
  if (regionH < 10) { g.restore(); return; }

  if (f.mode === 'clock' && f.ampm) {
    // "3:45:07" with a smaller "PM" on the same baseline
    const SUF = 0.34, ref = 400;
    g.font = `600 ${ref * SUF}px ${FONT_NUM}`;
    const sufRef = g.measureText(` ${f.ampm}`).width;
    const total = cells(g, digits, ref).total + sufRef;
    const em = Math.max(8, Math.min((W * 0.92 * ref) / total, (regionH * 0.86) / 0.74));
    const dW = cells(g, digits, em).total;
    g.font = `600 ${em * SUF}px ${FONT_NUM}`;
    const sw = g.measureText(` ${f.ampm}`).width;
    const x0 = (W - dW - sw) / 2, base = top + (regionH + em * 0.72) / 2;
    drawDigits(g, digits, x0 + dW / 2, base, em, color);
    g.font = `600 ${em * SUF}px ${FONT_NUM}`; g.fillStyle = color; g.textAlign = 'left'; g.textBaseline = 'alphabetic';
    g.fillText(` ${f.ampm}`, x0 + dW, base);
    g.restore(); return;
  }

  const labelH = f.label ? mi(0.08) : 0;
  const em = fitDigits(g, digits, W * 0.92, (regionH - labelH) * 0.86);
  const digitH = em * 0.72, blockH = labelH + digitH;
  const y0 = top + (regionH - blockH) / 2;
  if (f.label) {
    g.font = `700 ${mi(0.06)}px ${FONT_NUM}`; g.fillStyle = C.label; g.textAlign = 'center'; g.textBaseline = 'middle';
    if ('letterSpacing' in g) g.letterSpacing = `${mi(0.012)}px`;
    g.fillText(f.label, W / 2, y0 + labelH / 2);
    if ('letterSpacing' in g) g.letterSpacing = '0px';
    g.textAlign = 'left';
  }
  drawDigits(g, digits, W / 2, y0 + labelH + digitH, em, color);
  g.restore();
}

// ---------- the shared timer: engine + settings + presenter message ----------
// One instance per app. Sources draw from it; the View > Countdown Timer panel drives it.
export class TimerHub {
  constructor({ getSettings, saveSettings, now = () => Date.now() } = {}) {
    this.getSettings = getSettings || (() => ({}));
    this.saveSettings = saveSettings || (() => {});
    this.engine = new TimerEngine(now);
    this.nowMs = now;
    this.msg = ''; this.msgAt = 0;
    this.listeners = new Set();
    this.engine.load(this.settings.set);
    this.engine.onChange = () => this._emit();
  }
  get settings() { return normalizeTimerSettings(this.getSettings().timer); }
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  _emit() { for (const fn of this.listeners) { try { fn(); } catch (e) { /* a listener failed */ } } }

  update(patch) {
    const cur = this.settings;
    const next = normalizeTimerSettings({ ...cur, ...patch, colors: { ...cur.colors, ...(patch.colors || {}) } });
    this.saveSettings({ timer: next });
    this._emit();
    return next;
  }
  load(sec) { this.update({ set: sec }); this.engine.load(sec); }
  toggle() { this.engine.toggle(this.settings.over === 'stop'); }
  reset() { this.engine.load(this.settings.set); }
  jog(sec) { this.engine.jog(sec); }
  setMode(mode) { this.update({ mode }); }
  say(text) { this.msg = String(text || '').trim(); this.msgAt = this.nowMs(); this._emit(); }
  clearMessage() { this.msg = ''; this._emit(); }

  // Called a few times a second: stops at zero when asked to, and returns the frame to draw.
  frame(date = new Date()) {
    const s = this.settings;
    if (this.engine.running && !this.engine.countUp && s.over === 'stop' && this.engine.remaining() <= 0) this.engine.stopAtZero();
    return { frame: buildFrame(this.engine, s, this.msg, this.msgAt, date, this.nowMs()), settings: s };
  }
}
