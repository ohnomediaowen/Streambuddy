// Editor for a track's EQ, compressor and limiter. Used by the cue inspector and the pad window.
import { defaultFx, eqResponse, EQ_BANDS } from './fx.js';

const BAND_NAMES = { hpf: 'High-pass', low: 'Low shelf', mid1: 'Mid 1', mid2: 'Mid 2', high: 'High shelf' };

function h(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

const fmtFreq = (f) => (f >= 1000 ? `${(f / 1000).toFixed(f >= 10000 ? 0 : 1)}k` : `${Math.round(f)}`);
const toLog = (f) => Math.log10(Math.max(20, Math.min(20000, f)));
const fromLog = (v) => Math.round(Math.pow(10, v));

// onChange(nextFx, live): live is true while a slider is being dragged.
export function renderFxEditor(box, fxIn, { onChange, disabled = false }) {
  let fx = JSON.parse(JSON.stringify(fxIn));
  const commit = (live) => onChange(JSON.parse(JSON.stringify(fx)), live);
  const root = h('div', 'fx');
  box.append(root);

  const top = h('div', 'fx-top');
  const en = h('label', 'check');
  const enc = h('input');
  enc.type = 'checkbox';
  enc.checked = fx.enabled;
  enc.disabled = disabled;
  en.append(enc, document.createTextNode('Use EQ and dynamics on this track'));
  const reset = h('button', 'btn', 'Reset');
  reset.disabled = disabled;
  top.append(en, h('span', 'spacer'), reset);
  root.append(top);

  const canvas = h('canvas', 'fx-curve');
  root.append(canvas);

  const bands = h('div', 'fx-bands');
  root.append(bands);
  const dyn = h('div', 'fx-dyn');
  root.append(dyn);

  const slider = (min, max, step, value, onInput, fmt) => {
    const wrap = h('div', 'fx-slider');
    const r = h('input');
    r.type = 'range'; r.min = min; r.max = max; r.step = step; r.value = value;
    r.disabled = disabled;
    const out = h('span', 'fx-val', fmt(value));
    r.addEventListener('input', () => { const v = parseFloat(r.value); out.textContent = fmt(v); onInput(v); commit(true); draw(); });
    r.addEventListener('change', () => commit(false));
    wrap.append(r, out);
    return wrap;
  };
  const onBox = (obj, label) => {
    const l = h('label', 'check fx-on');
    const c = h('input');
    c.type = 'checkbox';
    c.checked = obj.on;
    c.disabled = disabled;
    c.addEventListener('change', () => { obj.on = c.checked; commit(false); draw(); paint(); });
    l.append(c, document.createTextNode(label));
    return l;
  };

  const build = () => {
    bands.replaceChildren();
    dyn.replaceChildren();
    for (const [k] of EQ_BANDS) {
      const b = fx[k];
      const col = h('div', 'fx-band');
      col.dataset.k = k;
      col.append(onBox(b, BAND_NAMES[k]));
      col.append(h('span', 'fx-lbl', 'Frequency'));
      col.append(slider(toLog(20), toLog(20000), 0.005, toLog(b.freq), (v) => { b.freq = fromLog(v); }, (v) => `${fmtFreq(fromLog(v))} Hz`));
      if (k !== 'hpf') {
        col.append(h('span', 'fx-lbl', 'Gain'));
        col.append(slider(-18, 18, 0.5, b.gain, (v) => { b.gain = v; }, (v) => `${v > 0 ? '+' : ''}${v.toFixed(1)} dB`));
      }
      if (k === 'mid1' || k === 'mid2') {
        col.append(h('span', 'fx-lbl', 'Width (Q)'));
        col.append(slider(0.1, 10, 0.05, b.q, (v) => { b.q = v; }, (v) => v.toFixed(2)));
      }
      bands.append(col);
    }
    const c = fx.comp;
    const comp = h('div', 'fx-band fx-comp');
    comp.dataset.k = 'comp';
    comp.append(onBox(c, 'Compressor'));
    const grid = h('div', 'fx-grid');
    const item = (label, el2) => { const w = h('div'); w.append(h('span', 'fx-lbl', label), el2); grid.append(w); };
    item('Threshold', slider(-60, 0, 0.5, c.threshold, (v) => { c.threshold = v; }, (v) => `${v.toFixed(1)} dB`));
    item('Ratio', slider(1, 20, 0.1, c.ratio, (v) => { c.ratio = v; }, (v) => `${v.toFixed(1)}:1`));
    item('Attack', slider(0.001, 0.2, 0.001, c.attack, (v) => { c.attack = v; }, (v) => `${Math.round(v * 1000)} ms`));
    item('Release', slider(0.02, 1, 0.01, c.release, (v) => { c.release = v; }, (v) => `${Math.round(v * 1000)} ms`));
    item('Knee', slider(0, 30, 1, c.knee, (v) => { c.knee = v; }, (v) => `${v} dB`));
    item('Make-up', slider(0, 24, 0.5, c.makeup, (v) => { c.makeup = v; }, (v) => `+${v.toFixed(1)} dB`));
    comp.append(grid);
    const l = fx.limit;
    const lim = h('div', 'fx-band fx-limit');
    lim.dataset.k = 'limit';
    lim.append(onBox(l, 'Limiter'));
    lim.append(h('span', 'fx-lbl', 'Ceiling'));
    lim.append(slider(-24, 0, 0.1, l.ceiling, (v) => { l.ceiling = v; }, (v) => `${v.toFixed(1)} dB`));
    lim.append(h('div', 'hint', 'Nothing on this track goes above the ceiling.'));
    dyn.append(comp, lim);
    paint();
  };

  // Dims sections that are switched off.
  const paint = () => {
    root.classList.toggle('off', !fx.enabled);
    for (const col of root.querySelectorAll('.fx-band')) {
      const obj = fx[col.dataset.k];
      col.classList.toggle('band-off', !obj?.on);
    }
  };

  function draw() {
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const hgt = canvas.clientHeight;
    if (!w || !hgt) return;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(hgt * dpr);
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const css = getComputedStyle(document.documentElement);
    const line = css.getPropertyValue('--line').trim() || '#2d3443';
    const faint = css.getPropertyValue('--faint').trim() || '#5c6578';
    const curve = css.getPropertyValue('--go').trim() || '#2fbf71';
    const range = 18;
    const xOf = (f) => ((toLog(f) - toLog(20)) / (toLog(20000) - toLog(20))) * w;
    const yOf = (db) => hgt / 2 - (db / range) * (hgt / 2 - 6);
    ctx.clearRect(0, 0, w, hgt);
    ctx.strokeStyle = line;
    ctx.lineWidth = 1;
    ctx.fillStyle = faint;
    ctx.font = '10px system-ui, sans-serif';
    for (const f of [50, 100, 200, 500, 1000, 2000, 5000, 10000]) {
      const x = Math.round(xOf(f)) + 0.5;
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, hgt); ctx.stroke();
      ctx.fillText(fmtFreq(f), x + 3, hgt - 4);
    }
    for (const db of [-12, -6, 0, 6, 12]) {
      const y = Math.round(yOf(db)) + 0.5;
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
      if (db !== 0) ctx.fillText(`${db > 0 ? '+' : ''}${db}`, 3, y - 2);
    }
    const n = Math.max(64, Math.floor(w / 2));
    const freqs = Array.from({ length: n }, (_, i) => Math.pow(10, toLog(20) + (i / (n - 1)) * (toLog(20000) - toLog(20))));
    const resp = eqResponse(fx, freqs);
    ctx.strokeStyle = fx.enabled ? curve : faint;
    ctx.lineWidth = 2;
    ctx.beginPath();
    freqs.forEach((f, i) => {
      const x = xOf(f);
      const y = yOf(Math.max(-range, Math.min(range, resp[i])));
      if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y);
    });
    ctx.stroke();
  }

  enc.addEventListener('change', () => { fx.enabled = enc.checked; commit(false); paint(); draw(); });
  reset.addEventListener('click', () => {
    const enabled = fx.enabled;
    fx = defaultFx();
    fx.enabled = enabled;
    commit(false);
    build();
    draw();
  });
  build();
  requestAnimationFrame(draw);
  return { redraw: draw };
}
