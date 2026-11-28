import { test } from 'node:test';
import assert from 'node:assert/strict';
globalThis.window = globalThis.window || {};
const { CueCamClient } = await import('../src/renderer/js/cuecam.js');

function client() {
  const c = Object.create(CueCamClient.prototype);
  Object.assign(c, { pc: {}, gotMedia: true, lastTime: -1, stall: 0, good: 0, fails: 0, src: { online: true }, useMjpeg: false, stopped: false });
  c.log = { retries: [], fallbacks: 0 };
  c._teardown = () => {};
  c._startRtc = () => {};
  c._fallback = () => { c.log.fallbacks++; };
  return c;
}

test('a frozen picture only reconnects after 10 seconds, and never drops to MJPEG', () => {
  const c = client();
  let retries = 0;
  const orig = c._retry.bind(c);
  c._retry = (frozen) => { retries++; orig(frozen); };
  for (let i = 0; i < 9; i++) c.reportTime(5);
  assert.equal(retries, 0, 'nine stalled seconds are tolerated (the first tick sets the baseline)');
  c.reportTime(5);
  c.reportTime(5);
  assert.equal(retries, 1);
  // three more freeze episodes in a row still never trigger the fallback
  for (let e = 0; e < 3; e++) for (let i = 0; i < 12; i++) c.reportTime(5);
  assert.equal(c.log.fallbacks, 0);
  assert.equal(c.fails, 0);
});

test('a camera that cannot connect at all still falls back to MJPEG', () => {
  const c = client();
  c._retry(false);
  assert.equal(c.log.fallbacks, 0);
  c._retry(false);
  assert.equal(c.log.fallbacks, 1);
});

test('a camera that has been steady for 15 seconds is healthy again', () => {
  const c = client();
  c.fails = 1;
  for (let t = 1; t <= 15; t++) c.reportTime(t);
  assert.equal(c.fails, 0);
});
