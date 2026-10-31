import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PadPlayer } from '../../src/show/pad-player.js';
import { createSoundPad, resizePadGrid, normalizeSoundPad } from '../../src/show/model.js';

function setup(padSetup) {
  const sp = createSoundPad(2, 2);
  padSetup(sp.banks[0].pads);
  let time = 0;
  const log = [];
  const audio = {
    getDuration: () => 3,
    ensureLoaded: async () => {},
    play: (cue, opts) => {
      const v = { file: cue.file, loops: opts.loops, stopped: false, stop: (f) => { v.stopped = true; log.push(['stop', cue.file, f]); }, setVolumeNow() {}, rampVolume() {},
        pause: () => log.push(['pause', cue.file]), resume: () => log.push(['resume', cue.file]), seek: (t) => log.push(['seek', cue.file, t]) };
      log.push(['play', cue.file]);
      return v;
    },
  };
  const player = new PadPlayer({ audio, clock: { now: () => time }, getSoundPad: () => sp });
  const pads = sp.banks[0].pads;
  return { player, pads, log, advance: (dt) => { time += dt; player.tick(); }, plays: () => log.filter((l) => l[0] === 'play').map((l) => l[1]) };
}

test('one-shot pad plays to the end and retires', () => {
  const { player, pads, advance } = setup((p) => { p[0].file = 'a.wav'; });
  player.press(pads[0].id);
  assert.ok(player.isPlaying(pads[0].id));
  advance(2.9);
  assert.ok(player.isPlaying(pads[0].id));
  advance(0.2);
  assert.ok(!player.isPlaying(pads[0].id));
});

test('retrigger restart replaces, stop stops, overlap stacks', () => {
  const { player, pads, plays } = setup((p) => {
    p[0].file = 'a.wav'; p[0].retrigger = 'restart';
    p[1].file = 'b.wav'; p[1].retrigger = 'stop';
    p[2].file = 'c.wav'; p[2].retrigger = 'overlap';
  });
  player.press(pads[0].id); player.press(pads[0].id);
  assert.equal(player.voicesFor(pads[0].id).length, 1);
  player.press(pads[1].id); player.press(pads[1].id);
  assert.equal(player.voicesFor(pads[1].id).length, 0);
  player.press(pads[2].id); player.press(pads[2].id);
  assert.equal(player.voicesFor(pads[2].id).length, 2);
  assert.deepEqual(plays(), ['a.wav', 'a.wav', 'b.wav', 'c.wav', 'c.wav']);
});

test('toggle, loop and hold modes', () => {
  const { player, pads, advance } = setup((p) => {
    p[0].file = 't.wav'; p[0].mode = 'toggle';
    p[1].file = 'l.wav'; p[1].mode = 'loop';
    p[2].file = 'h.wav'; p[2].mode = 'hold';
  });
  player.press(pads[0].id);
  assert.ok(player.isPlaying(pads[0].id));
  player.press(pads[0].id);
  assert.ok(!player.isPlaying(pads[0].id));
  player.press(pads[1].id);
  advance(100);
  assert.ok(player.isPlaying(pads[1].id));
  player.press(pads[2].id);
  advance(10);
  assert.ok(player.isPlaying(pads[2].id));
  player.release(pads[2].id);
  assert.ok(!player.isPlaying(pads[2].id));
});

test('exclusive group stops other pads in the group', () => {
  const { player, pads } = setup((p) => {
    p[0].file = 'a.wav'; p[0].group = 1;
    p[1].file = 'b.wav'; p[1].group = 1;
    p[2].file = 'c.wav';
  });
  player.press(pads[0].id);
  player.press(pads[2].id);
  player.press(pads[1].id);
  assert.ok(!player.isPlaying(pads[0].id));
  assert.ok(player.isPlaying(pads[1].id));
  assert.ok(player.isPlaying(pads[2].id));
  player.stopAll();
  assert.equal(player.voices.size, 0);
});

test('trimmed pad plays only its region', () => {
  const { player, pads, advance } = setup((p) => { p[0].file = 'a.wav'; p[0].startTime = 1; p[0].endTime = 2; });
  player.press(pads[0].id);
  advance(0.9);
  assert.ok(player.isPlaying(pads[0].id));
  advance(0.2);
  assert.ok(!player.isPlaying(pads[0].id));
});

test('empty pads do nothing; grid resize keeps positions', () => {
  const { player, pads } = setup((p) => { p[3].file = 'd.wav'; p[3].label = 'Bell'; });
  assert.equal(player.press(pads[0].id), false);
  const sp = createSoundPad(2, 2);
  sp.banks[0].pads[3].label = 'Bell';
  resizePadGrid(sp, 3, 3);
  assert.equal(sp.banks[0].pads.length, 9);
  assert.equal(sp.banks[0].pads[4].label, 'Bell');
  const back = normalizeSoundPad(JSON.parse(JSON.stringify(sp)));
  assert.equal(back.banks[0].pads[4].label, 'Bell');
  assert.equal(normalizeSoundPad(null).banks.length, 4);
});

test('a pad stops when pressed a second time by default, and older shows switch over', () => {
  const { player, pads, plays } = setup((p) => { p[0].file = 'a.wav'; });
  player.press(pads[0].id);
  player.press(pads[0].id);
  assert.ok(!player.isPlaying(pads[0].id));
  assert.deepEqual(plays(), ['a.wav']);
  const old = { rows: 1, cols: 2, banks: [{ name: 'A', pads: [{ file: 'x.wav', retrigger: 'restart' }, { file: 'y.wav', retrigger: 'overlap' }] }] };
  const sp = normalizeSoundPad(old);
  assert.equal(sp.banks[0].pads[0].retrigger, 'stop');
  assert.equal(sp.banks[0].pads[1].retrigger, 'overlap');
  sp.banks[0].pads[0].retrigger = 'restart';
  assert.equal(normalizeSoundPad(JSON.parse(JSON.stringify(sp))).banks[0].pads[0].retrigger, 'restart', 'a restart chosen later is kept');
});

test('pad transport: play, pause, resume, stop and loop without restarting', () => {
  const { player, pads, plays, advance, log } = setup((p) => { p[0].file = 'a.wav'; });
  const id = pads[0].id;
  player.play(id);
  player.play(id); // play again doesn't restart or stop
  assert.deepEqual(plays(), ['a.wav']);
  advance(1);
  player.pause(id);
  assert.ok(player.isPaused(id));
  advance(10); // paused pads don't run out
  assert.ok(player.isPlaying(id));
  assert.equal(Math.round(player.status()[id].elapsed * 10) / 10, 1);
  player.play(id); // resumes
  assert.ok(!player.isPaused(id));
  assert.deepEqual(plays(), ['a.wav']);
  player.setLoop(id, true);
  advance(5);
  assert.ok(player.isPlaying(id), 'looping keeps it going past the end');
  assert.equal(player.status()[id].remaining, Infinity);
  player.setLoop(id, false);
  assert.ok(player.status()[id].remaining <= 3);
  advance(3.1);
  assert.ok(!player.isPlaying(id), 'plays out once looping is off');
  player.play(id);
  player.stopPad(id);
  assert.ok(!player.isPlaying(id));
  assert.ok(log.some((l) => l[0] === 'resume'));
});
