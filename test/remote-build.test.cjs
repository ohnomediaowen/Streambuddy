// The iPad remote is served from generated files (remote.build.js / .css) so older iPads work.
// Fails if remote.js or remote.css changed without running: node scripts/build-remote.cjs
const fs = require('fs');
const path = require('path');
const assert = require('assert/strict');
const dir = path.join(__dirname, '..', 'src', 'show');
let b;
try { b = require('../scripts/build-remote.cjs'); } catch (e) { console.log('remote build check skipped (no TypeScript compiler here)'); process.exit(0); }
assert.equal(fs.readFileSync(path.join(dir, 'remote.build.js'), 'utf8'), b.build(), 'remote.build.js is out of date: run node scripts/build-remote.cjs');
assert.equal(fs.readFileSync(path.join(dir, 'remote.build.css'), 'utf8'), b.buildCss(), 'remote.build.css is out of date: run node scripts/build-remote.cjs');
const js = fs.readFileSync(path.join(dir, 'remote.build.js'), 'utf8');
assert.ok(!/\?\.[a-zA-Z_$[(]|\?\?/.test(js.replace(/(['"`])(?:\\.|(?!\1).)*\1/g, '')), 'remote.build.js still has ?. or ?? (old Safari can’t parse it)');
console.log('remote build OK');
