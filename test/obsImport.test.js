'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { importObsCollection, obsColor } = require('../src/main/obsImport');
const L = require('../src/shared/layout');

const json = fs.readFileSync(path.join(__dirname, 'fixtures', 'obs-sample.json'), 'utf8');
const { collection: c, warnings, stats } = importObsCollection(json, { baseWidth: 1920, baseHeight: 1080 });
const byName = (n) => Object.values(c.sources).find((s) => s.name === n);
const sceneByName = (n) => c.scenes.find((s) => s.name === n);

assert.deepStrictEqual(c.scenes.map((s) => s.name), ['Starting Soon', 'Gameplay', 'Just Chatting']);
assert.strictEqual(c.currentSceneId, sceneByName('Gameplay').id);
assert.strictEqual(obsColor(0xff0000ff), 'rgba(255, 0, 0, 1)');

// types
assert.strictEqual(byName('Display').type, 'screen');
assert.strictEqual(byName('Webcam').type, 'camera');
assert.strictEqual(byName('Alerts').type, 'browser');
assert.strictEqual(byName('Title').type, 'text');
assert.strictEqual(byName('Title').settings.bold, true);
assert.strictEqual(byName('Plugin Thing'), undefined, 'unused unsupported source dropped');
assert.strictEqual(byName('Unused Image'), undefined, 'orphan sources dropped');
assert.ok(byName('Desktop Audio').global && byName('Desktop Audio').type === 'audio_out');
assert.ok(byName('Mic/Aux').global && byName('Mic/Aux').type === 'audio_in');
assert.strictEqual(byName('Desktop Audio').volume, 0.8);

// transforms
const gp = sceneByName('Gameplay');
const disp = gp.items.find((i) => i.sourceId === byName('Display').id);
assert.deepStrictEqual([disp.h.x, disp.h.y, disp.h.w, disp.h.h, disp.h.fit], [0, 0, 1920, 1080, 'contain']);
assert.strictEqual(disp.v.fit, 'cover', 'fullscreen layer covers vertical canvas');
assert.deepStrictEqual([disp.v.w, disp.v.h], [1080, 1920]);

// group flattening: webcam bounded 800x600 in group scaled 0.5 at (1500,700)
const cams = gp.items.filter((i) => i.sourceId === byName('Webcam').id);
assert.strictEqual(cams.length, 1);
assert.deepStrictEqual([cams[0].h.x, cams[0].h.y, cams[0].h.w, cams[0].h.h], [1500, 700, 400, 300]);
// frame image has unknown size -> pending, composed with group scale
const frame = gp.items.find((i) => i.sourceId === byName('Cam Frame').id);
assert.deepStrictEqual(frame.h.pending, { sx: 0.5, sy: 0.5, align: 5, px: 1500, py: 700 });
assert.strictEqual(frame.v.derive, true);
L.resolvePending(frame.h, 800, 600);
assert.deepStrictEqual([frame.h.x, frame.h.y, frame.h.w, frame.h.h], [1500, 700, 400, 300]);

// browser source has natural size -> resolved immediately
const alerts = gp.items.find((i) => i.sourceId === byName('Alerts').id);
assert.deepStrictEqual([alerts.h.x, alerts.h.y, alerts.h.w, alerts.h.h], [560, 100, 800, 600]);
// vertical derived: scaled by 1080/1920 and centred
assert.ok(Math.abs(alerts.v.x - 315) < 1e-6 && Math.abs(alerts.v.w - 450) < 1e-6);
assert.ok(Math.abs(alerts.v.y - (100 * 0.5625 + (1920 - 1080 * 0.5625) / 2)) < 1e-6);

// bottom-right aligned bounded webcam with crop, cover fit
const jc = sceneByName('Just Chatting');
const wc = jc.items.find((i) => i.sourceId === byName('Webcam').id);
assert.deepStrictEqual([wc.h.x, wc.h.y, wc.h.w, wc.h.h, wc.h.fit, wc.h.crop.l], [960, 0, 960, 1080, 'cover', 100]);
// nested scene scaled 0.5 resolves against canvas size
const nested = jc.items.find((i) => i.sourceId === sceneByName('Gameplay').id);
assert.deepStrictEqual([nested.h.x, nested.h.y, nested.h.w, nested.h.h], [0, 0, 960, 540]);
assert.strictEqual(jc.items.length, 2, 'missing source skipped');

// centred text has unknown size -> pending with centre anchor
const title = sceneByName('Starting Soon').items[1];
assert.strictEqual(title.h.pending.align, 0);

assert.ok(warnings.some((w) => /filters/.test(w)));
assert.ok(warnings.some((w) => /missing source/.test(w)));
console.log(`PASS obsImport (${stats.scenes} scenes, ${stats.sources} sources, ${warnings.length} warnings)`);
