import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PadPlayer } from '../../src/show/pad-player.js';
import { ProgramTakes } from '../../src/show/program-take.js';
import { createSoundPad } from '../../src/show/model.js';

function setup(padSetup) {
  const sp = createSoundPad(2, 2);
  padSetup(sp.banks[0].pads);
  let time = 0;
  const takes = new ProgramTakes(() => time);
  const events = [];
  const audio = {
    getDuration: () => 3,
    ensureLoaded: async () => {},
    isVideo: (cue) => /\.mp4$/.test(cue.file),
    play: (cue, opts) => ({ el: { file: cue.file }, opts, stop() {}, setVolumeNow() {}, rampVolume() {}, pause() {}, resume() {} }),
  };
  const player = new PadPlayer({
    audio, clock: { now: () => time }, getSoundPad: () => sp,
    onVideo: (e, info) => { events.push([e, info.padId]); takes.handle(e, info); },
  });
  return { player, pads: sp.banks[0].pads, takes, events, advance: (dt) => { time += dt; player.tick(); } };
}

test('a video pad takes the program feed and gives it back when it ends', () => {
  const { player, pads, takes, advance } = setup((p) => { p[0].file = 'clip.mp4'; });
  player.press(pads[0].id);
  assert.deepEqual(takes.frames().map((f) => f.el.file), ['clip.mp4']);
  advance(3.1);
  assert.deepEqual(takes.frames(), []);
});

test('an audio pad plays in the background and leaves the program alone', () => {
  const { player, pads, takes, events } = setup((p) => { p[0].file = 'clip.mp4'; p[1].file = 'sting.wav'; });
  player.press(pads[0].id);
  player.press(pads[1].id);
  assert.ok(player.isPlaying(pads[0].id));
  assert.ok(player.isPlaying(pads[1].id));
  assert.deepEqual(events, [['start', pads[0].id]]);
  assert.equal(takes.frames().length, 1);
});

test('firing another video pad replaces the clip on program', () => {
  const { player, pads, takes } = setup((p) => { p[0].file = 'a.mp4'; p[0].fadeOut = 0; p[1].file = 'b.mp4'; });
  player.press(pads[0].id);
  player.press(pads[1].id);
  assert.ok(!player.isPlaying(pads[0].id));
  assert.deepEqual(takes.frames().map((f) => f.el.file), ['b.mp4']);
});

test('pad fades also fade the picture; stopping cuts back to the scene', () => {
  const { player, pads, takes, advance } = setup((p) => { p[0].file = 'a.mp4'; p[0].fadeIn = 1; p[0].fadeOut = 2; });
  player.press(pads[0].id);
  advance(0.5);
  assert.ok(Math.abs(takes.frames()[0].alpha - 0.5) < 1e-9);
  advance(1);
  assert.equal(takes.frames()[0].alpha, 1);
  player.stopPad(pads[0].id);
  advance(1);
  assert.ok(Math.abs(takes.frames()[0].alpha - 0.5) < 1e-9);
  advance(1.1);
  assert.deepEqual(takes.frames(), []);
  assert.ok(!takes.active);
});
