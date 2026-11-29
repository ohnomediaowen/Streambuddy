import test from 'node:test';
import assert from 'node:assert/strict';

// Stubs so runtime.js can run in node and MediaRuntime can be exercised.
function fakeVideo() {
  return { tagName: 'VIDEO', attrs: {}, paused: true, readyState: 4, currentTime: 12, loads: 0, plays: 0,
    set src(x) { this.attrs.src = x; }, get src() { return this.attrs.src || ''; },
    setAttribute() {}, removeAttribute(k) { delete this.attrs[k]; }, load() { this.loads++; },
    pause() { this.paused = true; }, play() { this.paused = false; this.plays++; return Promise.resolve(); },
    style: {}, remove() {}, append() {} };
}
const host = { ...fakeVideo(), tagName: 'DIV', appendChild() {}, append() {} };
globalThis.window = { SBLayout: {}, api: { on: { browserFrame() {}, browserError() {} } } };
globalThis.document = { createElement: () => fakeVideo(), getElementById: () => host, body: host };

const { RuntimeManager } = await import('../src/renderer/js/runtime.js');

test('off-air video frees its decoder after a grace period and reloads when it goes live', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const audio = { attach() {}, detach() {}, ctx: { createMediaElementSource: () => ({}) } };
  const m = new RuntimeManager({ audio, onChange() {} });
  const r = m.ensure({ id: 'v1', type: 'media', settings: { file: 'D:/clip.mp4' } });
  await new Promise((res) => setImmediate(res));
  const v = r.el;
  assert.ok(v.src, 'starts with the file attached');

  m.syncLive(new Set(['v1']));                      // goes on air
  assert.equal(v.paused, false);
  m.syncLive(new Set());                            // leaves air
  assert.equal(v.paused, true);
  assert.ok(v.src, 'still attached during the grace period (transitions, quick re-takes)');
  t.mock.timers.tick(3001);
  assert.equal(v.src, '', 'source released so the decoder is freed');
  assert.ok(v.loads >= 1);

  m.syncLive(new Set(['v1']));                      // back on air
  assert.ok(v.src, 'source restored');
  assert.equal(v.paused, false);
});

test('taking the scene again inside the grace period cancels the unload', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const audio = { attach() {}, detach() {}, ctx: { createMediaElementSource: () => ({}) } };
  const m = new RuntimeManager({ audio, onChange() {} });
  const r = m.ensure({ id: 'v2', type: 'media', settings: { file: 'D:/clip.mp4' } });
  await new Promise((res) => setImmediate(res));
  m.syncLive(new Set(['v2'])); m.syncLive(new Set());
  t.mock.timers.tick(1000);
  m.syncLive(new Set(['v2']));
  t.mock.timers.tick(5000);
  assert.ok(r.el.src);
  assert.equal(r.el.paused, false);
});
