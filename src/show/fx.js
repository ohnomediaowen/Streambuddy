// Per-track processing: high-pass, 4-band parametric EQ, compressor and limiter.
// Shared by audio cues and sound pad buttons.

export function defaultFx() {
  return {
    enabled: false,
    hpf: { on: false, freq: 80 },
    low: { on: true, freq: 120, gain: 0 },
    mid1: { on: true, freq: 500, gain: 0, q: 1 },
    mid2: { on: true, freq: 2500, gain: 0, q: 1 },
    high: { on: true, freq: 8000, gain: 0 },
    comp: { on: false, threshold: -24, ratio: 3, attack: 0.01, release: 0.25, knee: 6, makeup: 0 },
    limit: { on: false, ceiling: -1 },
  };
}

// Fills in anything missing (older show files have no fx at all).
export function normalizeFx(fx) {
  const d = defaultFx();
  if (!fx || typeof fx !== 'object') return d;
  const out = { enabled: !!fx.enabled };
  for (const k of Object.keys(d)) {
    if (k === 'enabled') continue;
    out[k] = { ...d[k], ...(fx[k] && typeof fx[k] === 'object' ? fx[k] : {}) };
  }
  return out;
}

export function fxActive(fx) {
  return !!fx?.enabled;
}

// The filter stages in signal order: [key, BiquadFilterNode type].
export const EQ_BANDS = [
  ['hpf', 'highpass'],
  ['low', 'lowshelf'],
  ['mid1', 'peaking'],
  ['mid2', 'peaking'],
  ['high', 'highshelf'],
];

const dbToLin = (db) => Math.pow(10, db / 20);

// Web Audio's compressor adds its own make-up gain; this cancels it so make-up stays explicit
// and the limiter's ceiling is honoured.
export function autoMakeupDb(threshold, ratio) {
  const fullRange = threshold + (0 - threshold) / Math.max(1, ratio);
  return -0.6 * fullRange;
}

export class FxChain {
  constructor(ctx) {
    this.ctx = ctx;
    this.input = ctx.createGain();
    this.output = ctx.createGain();
    this.nodes = {};
    this.sig = null;
    this.input.connect(this.output);
  }

  signature(fx) {
    if (!fxActive(fx)) return 'off';
    return [...EQ_BANDS.map(([k]) => (fx[k].on ? k : '')), fx.comp.on ? 'comp' : '', fx.limit.on ? 'limit' : ''].join(',');
  }

  rebuild(fx) {
    try { this.input.disconnect(); } catch { /* ignore */ }
    for (const n of Object.values(this.nodes)) { try { n.disconnect(); } catch { /* ignore */ } }
    this.nodes = {};
    const chain = [];
    if (fxActive(fx)) {
      for (const [k, type] of EQ_BANDS) {
        if (!fx[k].on) continue;
        const f = this.ctx.createBiquadFilter();
        f.type = type;
        this.nodes[k] = f;
        chain.push(f);
      }
      if (fx.comp.on) {
        this.nodes.comp = this.ctx.createDynamicsCompressor();
        this.nodes.compGain = this.ctx.createGain();
        chain.push(this.nodes.comp, this.nodes.compGain);
      }
      if (fx.limit.on) {
        this.nodes.limit = this.ctx.createDynamicsCompressor();
        this.nodes.limitGain = this.ctx.createGain();
        chain.push(this.nodes.limit, this.nodes.limitGain);
      }
    }
    let prev = this.input;
    for (const n of chain) { prev.connect(n); prev = n; }
    prev.connect(this.output);
  }

  update(fx) {
    const sig = this.signature(fx);
    if (sig !== this.sig) { this.rebuild(fx); this.sig = sig; }
    if (!fxActive(fx)) return;
    const t = this.ctx.currentTime;
    const set = (param, v) => param.setTargetAtTime(v, t, 0.015);
    for (const [k] of EQ_BANDS) {
      const f = this.nodes[k];
      if (!f) continue;
      set(f.frequency, clampFreq(fx[k].freq));
      if (k === 'hpf') set(f.Q, 0.707);
      else set(f.gain, fx[k].gain || 0);
      if (k === 'mid1' || k === 'mid2') set(f.Q, Math.max(0.1, fx[k].q || 1));
    }
    if (this.nodes.comp) {
      const c = fx.comp;
      const n = this.nodes.comp;
      set(n.threshold, c.threshold);
      set(n.ratio, Math.max(1, Math.min(20, c.ratio)));
      set(n.knee, Math.max(0, Math.min(40, c.knee)));
      n.attack.setValueAtTime(Math.max(0.0005, Math.min(1, c.attack)), t);
      n.release.setValueAtTime(Math.max(0.01, Math.min(1, c.release)), t);
      set(this.nodes.compGain.gain, dbToLin((c.makeup || 0) - autoMakeupDb(c.threshold, c.ratio)));
    }
    if (this.nodes.limit) {
      const ceiling = Math.min(0, fx.limit.ceiling);
      const n = this.nodes.limit;
      set(n.threshold, ceiling);
      set(n.ratio, 20);
      set(n.knee, 0);
      n.attack.setValueAtTime(0.001, t);
      n.release.setValueAtTime(0.06, t);
      set(this.nodes.limitGain.gain, dbToLin(-autoMakeupDb(ceiling, 20)));
    }
  }

  // Gain reduction in dB from the compressor and limiter, for meters.
  reduction() {
    return {
      comp: this.nodes.comp ? this.nodes.comp.reduction : 0,
      limit: this.nodes.limit ? this.nodes.limit.reduction : 0,
    };
  }

  disconnect() {
    try { this.input.disconnect(); this.output.disconnect(); } catch { /* ignore */ }
    for (const n of Object.values(this.nodes)) { try { n.disconnect(); } catch { /* ignore */ } }
  }
}

const clampFreq = (f) => Math.max(20, Math.min(20000, Number(f) || 1000));

// Combined EQ response in dB at the given frequencies, for drawing the curve.
let responseCtx = null;
export function eqResponse(fx, freqs) {
  const out = new Float32Array(freqs.length);
  if (!fxActive(fx)) return out;
  if (!responseCtx) responseCtx = new OfflineAudioContext(1, 128, 48000);
  const f32 = new Float32Array(freqs);
  const mag = new Float32Array(freqs.length);
  const phase = new Float32Array(freqs.length);
  for (const [k, type] of EQ_BANDS) {
    const b = fx[k];
    if (!b.on) continue;
    const f = responseCtx.createBiquadFilter();
    f.type = type;
    f.frequency.value = clampFreq(b.freq);
    if (k === 'hpf') f.Q.value = 0.707; else f.gain.value = b.gain || 0;
    if (k === 'mid1' || k === 'mid2') f.Q.value = Math.max(0.1, b.q || 1);
    f.getFrequencyResponse(f32, mag, phase);
    for (let i = 0; i < out.length; i++) out[i] += 20 * Math.log10(Math.max(1e-6, mag[i]));
  }
  return out;
}
