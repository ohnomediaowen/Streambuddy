import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PlaylistPlayer } from '../../src/show/playlist-player.js';
import { createPlaylists, createPlaylistTrack, normalizePlaylists, SILENCE_DB } from '../../src/show/model.js';

function setup({ durations = [10, 10, 10], crossfade = 0, loop = true, shuffle = false } = {}) {
  const data = createPlaylists();
  Object.assign(data, { crossfade, loop, shuffle });
  const list = data.lists[0];
  list.tracks = durations.map((d, i) => createPlaylistTrack({ file: `/m/t${i}.wav`, label: `T${i}`, volume: -i }));
  const durOf = (file) => durations[Number(file.match(/t(\d+)/)[1])];
  let time = 0;
  const log = [];
  const audio = {
    getDuration: (cue) => durOf(cue.file),
    ensureLoaded: async () => {},
    play: (cue, opts) => {
      const v = { file: cue.file, vol: opts.volumeDb, ramps: [], stopped: null,
        stop: (f) => { v.stopped = f; log.push(['stop', cue.file]); }, rampVolume: (vals, d) => v.ramps.push([vals[0], vals[vals.length - 1], d]),
        setVolumeNow: (db) => { v.vol = db; }, pause: () => log.push(['pause', cue.file]), resume: () => log.push(['resume', cue.file]), seek: (t) => log.push(['seek', cue.file, t]) };
      log.push(['play', cue.file]);
      return v;
    },
  };
  const p = new PlaylistPlayer({ audio, clock: { now: () => time }, getData: () => data, random: () => 0 });
  const advance = (dt, step = 0.01) => { const end = time + dt; while (time < end - 1e-9) { time = Math.min(end, time + step); p.tick(); } };
  const plays = () => log.filter((l) => l[0] === 'play').map((l) => l[1].match(/t\d+/)[0]);
  return { p, data, list, log, advance, plays };
}

test('plays one track into the next and loops the list', () => {
  const { p, advance, plays } = setup({ durations: [2, 3, 1] });
  p.play();
  assert.equal(p.status().trackId, p.data().lists[0].tracks[0].id);
  advance(2.1);
  advance(3);
  advance(1);
  assert.deepEqual(plays(), ['t0', 't1', 't2', 't0']);
  assert.ok(p.playing);
});

test('stops at the end when the list does not loop, ready to start again', () => {
  const { p, advance, plays, list } = setup({ durations: [1, 1], loop: false });
  p.play();
  advance(2.2);
  assert.deepEqual(plays(), ['t0', 't1']);
  assert.ok(!p.playing);
  assert.equal(p.status().trackId, list.tracks[0].id);
});

test('crossfade overlaps tracks and fades both ways', () => {
  const { p, advance, plays, log } = setup({ durations: [10, 10], crossfade: 3 });
  p.play();
  advance(6.9);
  assert.deepEqual(plays(), ['t0']);
  advance(0.2);
  assert.deepEqual(plays(), ['t0', 't1']);
  const voices = log.filter((l) => l[0] === 'play');
  assert.equal(p.voices.length, 2);
  const [a, b] = p.voices.map((v) => v.voice);
  assert.equal(a.ramps[0][1], SILENCE_DB, 'outgoing fades to silence');
  assert.equal(b.vol, SILENCE_DB, 'incoming starts silent');
  assert.equal(b.ramps[0][1], -1, 'and rises to its own level');
  advance(3.1);
  assert.equal(p.voices.length, 1, 'the old track is gone after the crossfade');
  assert.ok(voices.length === 2);
});

test('transport: pause, resume, next, previous, stop, play a chosen track', () => {
  const { p, advance, plays, list } = setup({ durations: [10, 10, 10] });
  p.play();
  advance(1);
  p.pause();
  advance(30);
  assert.ok(p.paused);
  assert.equal(Math.round(p.status().elapsed), 1);
  p.play();
  assert.ok(!p.paused);
  p.next();
  assert.equal(p.status().trackId, list.tracks[1].id);
  advance(5);
  p.previous(); // more than 3 s in: back to the start of this track
  assert.equal(p.status().trackId, list.tracks[1].id);
  assert.ok(p.status().elapsed < 0.1);
  p.previous(); // at the start: the track before
  assert.equal(p.status().trackId, list.tracks[0].id);
  p.play(list.tracks[2].id);
  assert.equal(p.status().trackId, list.tracks[2].id);
  p.stop();
  assert.ok(!p.playing);
  p.play(); // starts the track that was playing
  assert.deepEqual(plays().slice(-1), ['t2']);
});

test('edits while playing: removing, reordering, queueing and levels', () => {
  const { p, advance, plays, list } = setup({ durations: [2, 2, 2, 2] });
  p.play();
  advance(0.5);
  // remove the playing track: it keeps playing, then the list carries on from its place
  const [t0, t1, t2, t3] = list.tracks;
  list.tracks = [t1, t2, t3];
  advance(1.6);
  assert.deepEqual(plays(), ['t0', 't1']);
  // queue a track to play next, out of order
  p.cue(t3.id);
  assert.equal(p.status().nextId, t3.id);
  advance(2);
  assert.deepEqual(plays(), ['t0', 't1', 't3']);
  p.setTrackVolume(t3.id, -9);
  assert.equal(p.cur.voice.vol, -9);
  list.tracks = [t3, t2, t1]; // reorder: after t3 comes t2
  assert.equal(p.status().nextId, t2.id);
});

test('shuffle plays every track once before repeating', () => {
  const { p, advance, plays } = setup({ durations: [1, 1, 1], shuffle: true });
  p.play();
  advance(3.1);
  const first3 = plays().slice(0, 3);
  assert.equal(new Set(first3).size, 3);
});

test('older shows get an empty playlist; settings are kept in range', () => {
  const pl = normalizePlaylists(undefined);
  assert.equal(pl.lists.length, 1);
  const n = normalizePlaylists({ crossfade: 99, volume: -200, lists: [{ name: 'BGM', tracks: [{ file: '/a.wav' }, {}] }] });
  assert.equal(n.crossfade, 30);
  assert.equal(n.volume, SILENCE_DB);
  assert.equal(n.lists[0].tracks.length, 1);
  assert.equal(n.currentId, n.lists[0].id);
});
