import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clampView, zoomAt, peaksFromChannels, peaksFromSummary, rulerStep, formatWaveTime, MIN_SPAN } from '../../src/show/waveform.js';

test('zoom keeps the point under the pointer in place', () => {
  const [a, b] = zoomAt(0, 10, 2.5, 0.5, 10);
  assert.ok(Math.abs(b - a - 5) < 1e-9);
  assert.ok(Math.abs((2.5 - a) / (b - a) - 0.25) < 1e-9);
});

test('zoom is limited to the file and to the closest zoom', () => {
  assert.deepEqual(zoomAt(0, 10, 5, 4, 10), [0, 10]);
  const [a, b] = zoomAt(0, 0.01, 0.005, 0.01, 10);
  assert.ok(Math.abs(b - a - MIN_SPAN) < 1e-9);
  const [c, d] = clampView(9, 12, 10);
  assert.ok(d <= 10 && c >= 0 && Math.abs(d - c - 3) < 1e-9);
});

test('peaks at overview and at sample level', () => {
  const sr = 1000;
  const ch = new Float32Array(1000).map((_, i) => (i < 500 ? 0.5 : -0.25));
  const wide = peaksFromChannels([ch], sr, 0, 1, 10);
  assert.equal(wide.maxs[0], 0.5);
  assert.equal(wide.mins[9], -0.25);
  assert.ok(wide.perBucket >= 2);
  const close = peaksFromChannels([ch], sr, 0.49, 0.51, 200);
  assert.ok(close.perBucket < 2);
  assert.equal(close.mins[0], close.maxs[0]);
  assert.ok(close.maxs[0] > 0.4 && close.maxs[199] < 0);
});

test('peaks from a 1 ms summary', () => {
  const n = 2000;
  const mins = new Float32Array(n).fill(-0.1);
  const maxs = new Float32Array(n).fill(0.1);
  maxs[1500] = 0.9;
  const p = peaksFromSummary({ mins, maxs, duration: 2 }, 1.4, 1.6, 20);
  assert.equal(p.buckets, 20);
  assert.ok(Math.max(...p.maxs) > 0.8);
});

test('ruler steps and time labels', () => {
  assert.equal(rulerStep(10, 900), 1);
  assert.equal(rulerStep(0.01, 900), 0.001);
  assert.equal(formatWaveTime(83.4567, 3), '1:23.457');
  assert.equal(formatWaveTime(5.25, 1), '0:05.3');
  assert.equal(formatWaveTime(7, 0), '0:07');
});
