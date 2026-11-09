// Builds src/show/remote.build.js, the iPad remote script that older iPads can run.
// Safari on iPads stuck on iOS 12 (iPad mini 2/3, iPad Air) has no optional chaining (?.), no ??,
// no pointer events and no replaceChildren, so the modern remote.js failed there and the page sat on
// "Connecting…". This downlevels the syntax to ES2015; remote-compat.js fills in the missing APIs.
// Run: node scripts/build-remote.cjs   (needs the TypeScript compiler: npm i -g typescript)
'use strict';
const fs = require('fs');
const path = require('path');
let ts;
try { ts = require('typescript'); } catch (e) { ts = require(path.join(require('child_process').execSync('npm root -g').toString().trim(), 'typescript')); }

const dir = path.join(__dirname, '..', 'src', 'show');
function build() {
  const src = fs.readFileSync(path.join(dir, 'remote.js'), 'utf8');
  const out = ts.transpileModule(src, {
    compilerOptions: { target: ts.ScriptTarget.ES2015, module: ts.ModuleKind.ESNext, removeComments: false, importHelpers: false, noEmitHelpers: false },
    reportDiagnostics: true,
  });
  if (out.diagnostics && out.diagnostics.length) throw new Error(out.diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('\n'));
  return `// GENERATED from remote.js by scripts/build-remote.cjs — edit remote.js, then run that script.\n(function () {\n${out.outputText.replace(/^"use strict";\n/, '"use strict";\n')}\n})();\n`;
}
// ---------- CSS: a plain fallback line before each declaration older Safari can't read ----------
// color-mix() (Safari 16.2), clamp() (13.1), dvh (15.4), inset (14.1). Modern browsers use the
// original line that follows; old ones drop it and keep the fallback.
function hex(c) {
  c = c.trim().toLowerCase();
  if (c === 'white') return [255, 255, 255, 1];
  if (c === 'black') return [0, 0, 0, 1];
  if (c === 'transparent') return [0, 0, 0, 0];
  const m = c.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/);
  if (!m) return null;
  const h = m[1].length === 3 ? m[1].replace(/./g, '$&$&') : m[1];
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)).concat(1);
}
function splitArgs(s) {
  const out = []; let depth = 0, cur = '';
  for (const ch of s) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}
// Replaces each fn( ... ) call (balanced parentheses) with repl(inner).
function replaceCalls(str, fn, repl) {
  let i, from = 0;
  while ((i = str.indexOf(fn + '(', from)) !== -1) {
    let depth = 0, j = i + fn.length;
    for (; j < str.length; j++) { if (str[j] === '(') depth++; else if (str[j] === ')' && --depth === 0) break; }
    const inner = str.slice(i + fn.length + 1, j);
    const r = repl(inner);
    str = str.slice(0, i) + r + str.slice(j + 1);
    from = i + r.length;
  }
  return str;
}
function buildCss() {
  const src = fs.readFileSync(path.join(dir, 'remote.css'), 'utf8');
  const vars = {};
  const root = src.match(/:root\s*\{([^}]*)\}/);
  if (root) for (const m of root[1].matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)) vars[m[1]] = m[2].trim();
  const resolve = (c) => { const v = c.match(/^var\(--([\w-]+)\)$/); return hex(v ? (vars[v[1]] || '') : c); };
  const mix = (inner) => {
    const [, a, b] = splitArgs(inner);
    const am = a.match(/^(.*?)\s+([\d.]+)%$/);
    const ca = am ? am[1].trim() : a, pa = am ? Number(am[2]) / 100 : 0.5;
    const ra = resolve(ca), rb = resolve(b);
    if (ra && rb) {
      const ch = [0, 1, 2].map((k) => Math.round((ra[k] * ra[3] * pa + rb[k] * rb[3] * (1 - pa)) / Math.max(0.0001, ra[3] * pa + rb[3] * (1 - pa))));
      const al = +(ra[3] * pa + rb[3] * (1 - pa)).toFixed(3);
      return al >= 1 ? `rgb(${ch.join(',')})` : `rgba(${ch.join(',')},${al})`;
    }
    // A per-element colour (var(--kc)): keep the stronger side.
    return pa >= 0.5 || b === 'transparent' ? ca : b;
  };
  const fallback = (val) => {
    let v = val;
    v = replaceCalls(v, 'color-mix', mix);
    v = replaceCalls(v, 'clamp', (inner) => splitArgs(inner)[1]);
    v = v.replace(/(\d)dvh\b/g, '$1vh');
    return v;
  };
  const insetLonghands = (val) => {
    const p = val.trim().split(/\s+/);
    const [t, r = t, b = t, l = r] = p;
    return `top: ${t}; right: ${r}; bottom: ${b}; left: ${l}`;
  };
  // Declarations live inside { ... }; rewrite each "prop: value" that needs it.
  return '/* GENERATED from remote.css by scripts/build-remote.cjs — edit remote.css, then run that script. */\n' +
    src.replace(/([{;]\s*)([-\w]+)\s*:\s*([^;{}]+?)(\s*)(?=[;}])/g, (all, pre, prop, val, sp) => {
      if (prop.startsWith('--')) return all;
      if (prop === 'inset') return `${pre}${insetLonghands(val)}; ${prop}: ${val}${sp}`;
      if (!/color-mix\(|clamp\(|\ddvh\b/.test(val)) return all;
      const fb = fallback(val);
      return fb === val ? all : `${pre}${prop}: ${fb}; ${prop}: ${val}${sp}`;
    });
}

module.exports = { build, buildCss };
if (require.main === module) {
  fs.writeFileSync(path.join(dir, 'remote.build.js'), build());
  fs.writeFileSync(path.join(dir, 'remote.build.css'), buildCss());
  console.log('wrote src/show/remote.build.js and remote.build.css');
}
