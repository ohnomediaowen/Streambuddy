import { test } from 'node:test';
import assert from 'node:assert/strict';
globalThis.window = { SBLayout: {} };
const { liveSourceIds } = await import('../src/renderer/js/compositor.js');

// Which sources are on air decides which videos keep playing, so a mistake here either freezes the
// live picture (too few) or brings back the "every video decodes at once" stalls (too many).
function make(col, { preview = null, previewOn = false, trans = null } = {}) {
  return { liveSourceIds: () => liveSourceIds(col, { previewId: previewOn ? preview : null, trans }) };
}
const scene = (id, ...ids) => ({ id, items: ids.map((sourceId) => ({ sourceId })) });
const col = {
  currentSceneId: 'A',
  scenes: [scene('A', 'v1', 'S-N'), scene('B', 'v2'), scene('C', 'v3'), scene('N', 'v4', 'cam')],
  sources: { v1: { type: 'media' }, v2: { type: 'media' }, v3: { type: 'media' }, v4: { type: 'media' }, cam: { type: 'cuecam' }, 'S-N': { type: 'scene', id: 'N' }, N: { type: 'scene', id: 'N' } },
};
col.sources['S-N'].id = 'N';

test('only the program scene, and scenes nested in it, are on air', () => {
  const live = make(col).liveSourceIds();
  assert.deepEqual([...live].sort(), ['S-N', 'cam', 'v1', 'v4']);
  assert.equal(live.has('v2'), false);
  assert.equal(live.has('v3'), false);
});

test('studio-mode preview is on air only when the preview exists', () => {
  assert.equal(make(col, { preview: 'B', previewOn: false }).liveSourceIds().has('v2'), false);
  assert.equal(make(col, { preview: 'B', previewOn: true }).liveSourceIds().has('v2'), true);
});

test('both ends of a running transition stay on air', () => {
  const live = make(col, { trans: { from: 'C', to: 'A' } }).liveSourceIds();
  assert.equal(live.has('v3'), true);
  assert.equal(live.has('v1'), true);
  assert.equal(live.has('v2'), false);
});

test('a scene nested inside itself does not loop forever', () => {
  const loop = { currentSceneId: 'A', scenes: [scene('A', 'self', 'v1')], sources: { self: { type: 'scene', id: 'A' }, v1: { type: 'media' } } };
  assert.deepEqual([...make(loop).liveSourceIds()].sort(), ['self', 'v1']);
});
