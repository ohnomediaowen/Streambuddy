import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Engine } from '../../src/show/engine.js';
import {
  createShow, createCue, nextCueNumber, parseTime, formatTime, serializeShow,
  deserializeShow, reidCues, fadeValueDb, SILENCE_DB,
} from '../../src/show/model.js';

function setup(cues, durations = {}) {
  const show = createShow();
  show.cueLists[0].cues = cues;
  let time = 0;
  const log = [];
  const handles = new Map();
  const backend = {
    getDuration: (cue) => durations[cue.id] ?? (cue.file ? 10 : null),
    ensureLoaded: async () => {},
    play(cue, opts) {
      log.push(['play', cue.id, Number(opts.offset.toFixed(3))]);
      const h = {
        stopped: false,
        volume: opts.volumeDb,
        stop: (fade) => { h.stopped = true; log.push(['stop', cue.id, fade]); },
        pause: () => log.push(['pause', cue.id]),
        resume: () => log.push(['resume', cue.id]),
        setVolumeNow: (db) => { h.volume = db; },
        rampVolume: (values, dur) => { h.volume = values[values.length - 1]; h.ramp = { values, dur }; },
      };
      handles.set(cue.id, h);
      return h;
    },
  };
  const engine = new Engine({ backend, clock: { now: () => time }, getShow: () => show });
  engine.initPlayheads();
  const listId = show.cueLists[0].id;
  const advance = (dt, step = 0.01) => {
    const end = time + dt;
    while (time < end - 1e-9) { time = Math.min(end, time + step); engine.tick(); }
  };
  return { show, engine, log, handles, listId, advance, plays: () => log.filter((l) => l[0] === 'play').map((l) => l[1]) };
}

const audio = (id, extra = {}) => createCue('audio', { id, file: `/media/${id}.wav`, ...extra });

test('GO starts the cue at the playhead and advances', () => {
  const a = audio('a'); const b = audio('b');
  const { engine, listId, plays } = setup([a, b]);
  assert.equal(engine.getPlayhead(listId), 'a');
  engine.go(listId);
  assert.deepEqual(plays(), ['a']);
  assert.equal(engine.getPlayhead(listId), 'b');
  engine.go(listId);
  assert.deepEqual(plays(), ['a', 'b']);
  assert.equal(engine.getPlayhead(listId), null);
  assert.equal(engine.go(listId), null);
});

test('pre-wait delays the action', () => {
  const a = audio('a', { preWait: 2 });
  const { engine, listId, plays, advance } = setup([a]);
  engine.go(listId);
  assert.deepEqual(plays(), []);
  assert.equal(engine.status('a').phase, 'prewait');
  advance(1.99);
  assert.deepEqual(plays(), []);
  advance(0.02);
  assert.deepEqual(plays(), ['a']);
});

test('auto-continue fires after post-wait and playhead skips the chain', () => {
  const a = audio('a', { continueMode: 'auto-continue', postWait: 1.5 });
  const b = audio('b');
  const c = audio('c');
  const { engine, listId, plays, advance } = setup([a, b, c]);
  engine.go(listId);
  assert.equal(engine.getPlayhead(listId), 'c');
  advance(1.4);
  assert.deepEqual(plays(), ['a']);
  advance(0.2);
  assert.deepEqual(plays(), ['a', 'b']);
});

test('auto-follow fires when the action ends', () => {
  const a = audio('a', { continueMode: 'auto-follow' });
  const b = audio('b');
  const { engine, listId, plays, advance } = setup([a, b], { a: 3 });
  engine.go(listId);
  advance(2.9);
  assert.deepEqual(plays(), ['a']);
  advance(0.2);
  assert.deepEqual(plays(), ['a', 'b']);
  assert.equal(engine.status('a'), null);
});

test('instant memo cues chain immediately', () => {
  const m = createCue('memo', { id: 'm', continueMode: 'auto-continue' });
  const a = audio('a');
  const { engine, listId, plays } = setup([m, a]);
  engine.go(listId);
  assert.deepEqual(plays(), ['a']);
});

test('wait cue then auto-follow', () => {
  const w = createCue('wait', { id: 'w', duration: 2, continueMode: 'auto-follow' });
  const a = audio('a');
  const { engine, listId, plays, advance } = setup([w, a]);
  engine.go(listId);
  advance(1.9);
  assert.deepEqual(plays(), []);
  advance(0.2);
  assert.deepEqual(plays(), ['a']);
});

test('audio loops: finite loops extend duration, infinite never ends', () => {
  const a = audio('a', { loops: 3 });
  const b = audio('b', { loops: 0 });
  const { engine, listId, advance } = setup([a, b], { a: 2, b: 2 });
  engine.go(listId); engine.go(listId);
  advance(5.9);
  assert.ok(engine.status('a'));
  advance(0.2);
  assert.equal(engine.status('a'), null);
  advance(100, 0.5);
  assert.ok(engine.status('b'));
  assert.equal(engine.status('b').duration, Infinity);
});

test('start/end trim limits duration', () => {
  const a = audio('a', { startTime: 2, endTime: 5 });
  const { engine, listId } = setup([a], { a: 10 });
  engine.go(listId);
  assert.equal(engine.status('a').duration, 3);
});

test('fade cue ramps target and stops it when done', () => {
  const a = audio('a', { volume: 0, loops: 0 });
  const f = createCue('fade', { id: 'f', target: 'a', duration: 4, volume: SILENCE_DB, stopTargetWhenDone: true });
  const { engine, listId, handles, advance } = setup([a, f]);
  engine.go(listId);
  advance(1);
  engine.go(listId);
  assert.equal(handles.get('a').ramp.dur, 4);
  advance(2);
  const mid = engine.status('a').levelDb;
  assert.ok(mid < 0 && mid > SILENCE_DB, `mid fade level ${mid}`);
  advance(2.1);
  assert.equal(engine.status('a'), null);
  assert.equal(handles.get('a').stopped, true);
});

test('fade without stop leaves target at new level', () => {
  const a = audio('a', { volume: 0, loops: 0 });
  const f = createCue('fade', { id: 'f', target: 'a', duration: 1, volume: -12, stopTargetWhenDone: false });
  const { engine, listId, advance } = setup([a, f]);
  engine.go(listId); engine.go(listId);
  advance(1.5);
  assert.equal(engine.status('a').levelDb, -12);
});

test('parallel group starts all children and ends with the longest', () => {
  const g = createCue('group', { id: 'g', mode: 'parallel', children: [audio('a'), audio('b', { preWait: 1 })], continueMode: 'auto-follow' });
  const after = audio('z');
  const { engine, listId, plays, advance } = setup([g, after], { a: 2, b: 3 });
  engine.go(listId);
  assert.deepEqual(plays(), ['a']);
  advance(1.05);
  assert.deepEqual(plays(), ['a', 'b']);
  advance(2.9);
  assert.deepEqual(plays(), ['a', 'b']);
  advance(0.1);
  assert.deepEqual(plays(), ['a', 'b', 'z']);
  assert.equal(engine.status('g'), null);
});

test('sequence group chains children by their continue modes', () => {
  const g = createCue('group', {
    id: 'g', mode: 'sequence',
    children: [audio('a', { continueMode: 'auto-follow' }), audio('b')],
  });
  const { engine, listId, plays, advance } = setup([g], { a: 1, b: 1 });
  engine.go(listId);
  assert.deepEqual(plays(), ['a']);
  advance(1.05);
  assert.deepEqual(plays(), ['a', 'b']);
  advance(1.1);
  assert.equal(engine.status('g'), null);
});

test('stop cue stops target; start cue starts target without moving playhead', () => {
  const a = audio('a', { loops: 0 });
  const s = createCue('stop', { id: 's', target: 'a' });
  const st = createCue('start', { id: 'st', target: 'a' });
  const { engine, listId, advance, plays } = setup([a, s, st]);
  engine.go(listId);
  advance(1);
  engine.go(listId);
  assert.equal(engine.status('a'), null);
  engine.go(listId);
  assert.deepEqual(plays(), ['a', 'a']);
  assert.equal(engine.getPlayhead(listId), null);
});

test('goto cue moves playhead', () => {
  const a = audio('a'); const b = audio('b');
  const gt = createCue('goto', { id: 'gt', target: 'a' });
  const { engine, listId } = setup([a, b, gt]);
  engine.setPlayhead(listId, 'gt');
  engine.go(listId);
  assert.equal(engine.getPlayhead(listId), 'a');
});

test('pause and resume shift timing', () => {
  const a = audio('a', { continueMode: 'auto-follow' });
  const b = audio('b');
  const { engine, listId, advance, plays, log } = setup([a, b], { a: 2 });
  engine.go(listId);
  advance(1);
  engine.pauseAll();
  advance(5);
  assert.deepEqual(plays(), ['a']);
  engine.resumeAll();
  advance(0.9);
  assert.deepEqual(plays(), ['a']);
  advance(0.2);
  assert.deepEqual(plays(), ['a', 'b']);
  assert.ok(log.some((l) => l[0] === 'pause'));
});

test('stop all clears everything including pending pre-waits', () => {
  const a = audio('a', { loops: 0 });
  const b = audio('b', { preWait: 5 });
  const { engine, listId, advance, plays } = setup([a, b]);
  engine.go(listId); engine.go(listId);
  engine.stopAll();
  advance(6);
  assert.deepEqual(plays(), ['a']);
  assert.equal(engine.activeRuns().length, 0);
});

test('disarmed cue is skipped but still continues', () => {
  const a = audio('a', { armed: false, continueMode: 'auto-continue' });
  const b = audio('b');
  const { engine, listId, plays } = setup([a, b]);
  engine.go(listId);
  assert.deepEqual(plays(), ['b']);
});

test('late audio start is offset to stay in sync', () => {
  const a = audio('a', { preWait: 1 });
  const { engine, listId, advance, log } = setup([a]);
  engine.go(listId);
  advance(1.05, 0.05);
  const play = log.find((l) => l[0] === 'play');
  assert.ok(play[2] >= 0 && play[2] <= 0.05);
});

test('self-starting loop of instant cues does not overflow the stack', () => {
  const st = createCue('start', { id: 'st', target: 'st', continueMode: 'none' });
  const { engine, listId, advance } = setup([st]);
  engine.go(listId);
  advance(0.1);
  assert.ok(true);
});

// ---------- model ----------

test('cue numbering', () => {
  const show = createShow();
  show.cueLists[0].cues = [createCue('memo', { number: '1' }), createCue('memo', { number: '2' })];
  assert.equal(nextCueNumber(show, '2'), '3');
  assert.equal(nextCueNumber(show, '1'), '1.1');
  assert.equal(nextCueNumber(show, ''), '3');
});

test('time parsing and formatting', () => {
  assert.equal(parseTime('83.5'), 83.5);
  assert.equal(parseTime('1:23.5'), 83.5);
  assert.equal(parseTime('1:00:00'), 3600);
  assert.equal(parseTime('2m3s'), 123);
  assert.equal(parseTime('abc'), null);
  assert.equal(formatTime(83.5), '01:23.50');
  assert.equal(formatTime(3725.25), '1:02:05.25');
  assert.equal(formatTime(59.999), '01:00.00');
});

test('fade value interpolation', () => {
  assert.equal(fadeValueDb(0, -60, 'linear', 0.5), -30);
  assert.equal(fadeValueDb(0, -60, 'scurve', 0), 0);
  assert.equal(fadeValueDb(0, -60, 'scurve', 1), -60);
});

test('show round-trips and paste re-ids targets', () => {
  const show = createShow();
  const a = audio('a'); const f = createCue('fade', { target: 'a' });
  show.cueLists[0].cues = [a, f, createCue('group', { children: [createCue('memo')] })];
  const back = deserializeShow(serializeShow(show));
  assert.equal(back.cueLists[0].cues.length, 3);
  assert.equal(back.cueLists[0].cues[2].children.length, 1);
  const copy = reidCues([a, f]);
  assert.notEqual(copy[0].id, 'a');
  assert.equal(copy[1].target, copy[0].id);
  assert.throws(() => deserializeShow('{"format":"other"}'));
});

test('AIFF decoder reads 16-bit big-endian PCM', async () => {
  const { decodeAiff, looksLikeAiff } = await import('../../src/show/aiff.js');
  const frames = 4;
  const samples = [0, 16384, -16384, 32767];
  const comm = Buffer.alloc(18);
  comm.writeInt16BE(1, 0); comm.writeUInt32BE(frames, 2); comm.writeInt16BE(16, 6);
  // 44100 as 80-bit extended
  comm.writeUInt16BE(16383 + 15, 8); comm.writeUInt32BE(0xac440000, 10); comm.writeUInt32BE(0, 14);
  const ssnd = Buffer.alloc(8 + frames * 2);
  samples.forEach((s, i) => ssnd.writeInt16BE(s, 8 + i * 2));
  const chunk = (id, b) => Buffer.concat([Buffer.from(id), Buffer.from([0, 0, 0, 0]).fill(0), b]);
  const c1 = chunk('COMM', comm); c1.writeUInt32BE(comm.length, 4);
  const c2 = chunk('SSND', ssnd); c2.writeUInt32BE(ssnd.length, 4);
  const body = Buffer.concat([Buffer.from('AIFF'), c1, c2]);
  const head = Buffer.alloc(8); head.write('FORM'); head.writeUInt32BE(body.length, 4);
  const file = Buffer.concat([head, body]);
  const ab = file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength);
  assert.ok(looksLikeAiff(ab));
  const d = decodeAiff(ab);
  assert.equal(d.sampleRate, 44100);
  assert.equal(d.frames, 4);
  assert.equal(d.channels[0][1], 0.5);
  assert.equal(d.channels[0][2], -0.5);
});

test('seek moves a running cue and its follow timing', () => {
  const a = audio('a', { continueMode: 'auto-follow' });
  const b = audio('b');
  const { engine, listId, advance, plays, handles } = setup([a, b], { a: 10 });
  handles; // keep
  engine.go(listId);
  advance(1);
  assert.ok(engine.seek('a', 9));
  assert.ok(Math.abs(engine.status('a').elapsed - 9) < 0.02);
  advance(0.95);
  assert.deepEqual(plays(), ['a']);
  advance(0.1);
  assert.deepEqual(plays(), ['a', 'b']);
});

test('video and image cues run as media; image holds until stopped', () => {
  const v = createCue('video', { id: 'v', file: '/m/clip.mp4' });
  const i = createCue('image', { id: 'i', file: '/m/still.png' });
  const { engine, listId, advance, plays } = setup([v, i], { v: 4, i: 0 });
  engine.go(listId); engine.go(listId);
  assert.deepEqual(plays(), ['v', 'i']);
  advance(4.1);
  assert.equal(engine.status('v'), null);
  advance(60, 0.5);
  assert.ok(engine.status('i'));
  assert.equal(engine.status('i').duration, Infinity);
});

test('fade can move opacity of a visual cue', () => {
  const i = createCue('image', { id: 'i', file: '/m/still.png' });
  const f = createCue('fade', { id: 'f', target: 'i', duration: 2, fadeVolume: false, fadeOpacity: true, opacity: 0, stopTargetWhenDone: false });
  const { engine, listId, advance } = setup([i, f], { i: 0 });
  engine.go(listId); engine.go(listId);
  advance(1);
  const mid = engine.status('i').opacity;
  assert.ok(mid > 0 && mid < 1);
  advance(1.1);
  assert.equal(engine.status('i').opacity, 0);
});

test('audio fade-in rises from silence to the cue volume with the chosen shape', () => {
  const a = audio('a', { volume: -6, fadeIn: 4, fadeInCurve: 'linear' });
  const { engine, listId, advance, handles } = setup([a], { a: 10 });
  engine.go(listId);
  assert.ok(engine.status('a').levelDb <= -59.9, `starts silent, was ${engine.status('a').levelDb}`);
  assert.equal(handles.get('a').ramp.dur, 4);
  advance(2);
  const mid = engine.status('a').levelDb;
  assert.ok(Math.abs(mid - -33) < 0.5, `linear halfway (-33 dB), was ${mid}`);
  advance(2.1);
  assert.equal(engine.status('a').levelDb, -6);
});

test('fade-in shapes differ halfway through', () => {
  const at = (curve) => {
    const a = audio('a', { volume: 0, fadeIn: 2, fadeInCurve: curve });
    const { engine, listId, advance } = setup([a], { a: 10 });
    engine.go(listId);
    advance(1);
    return engine.status('a').levelDb;
  };
  const fast = at('fast-start');
  const slow = at('slow-start');
  const lin = at('linear');
  assert.ok(fast > lin && lin > slow, `fast ${fast}, linear ${lin}, slow ${slow}`);
});

test('fade-in pauses, replays on restart and ends on seek past it', () => {
  const a = audio('a', { volume: 0, fadeIn: 2, fadeInCurve: 'linear' });
  const { engine, listId, advance } = setup([a], { a: 10 });
  engine.go(listId);
  advance(1);
  engine.pauseAll();
  const held = engine.status('a').levelDb;
  advance(5);
  assert.equal(engine.status('a').levelDb, held);
  engine.resumeAll();
  advance(1.1);
  assert.equal(engine.status('a').levelDb, 0);
  engine.seek('a', 0);
  assert.ok(engine.status('a').levelDb <= -59.9, 'restart replays the fade-in');
  engine.seek('a', 5);
  assert.equal(engine.status('a').levelDb, 0);
});

test('volume changed during a fade-in becomes the new target', () => {
  const a = audio('a', { volume: 0, fadeIn: 2, fadeInCurve: 'linear' });
  const { engine, listId, advance } = setup([a], { a: 10 });
  engine.go(listId);
  advance(1);
  engine.setLiveLevel('a', 'volume', -12);
  advance(1.1);
  assert.equal(engine.status('a').levelDb, -12);
});

test('no fade-in by default', () => {
  const a = audio('a', { volume: -3 });
  const { engine, listId } = setup([a], { a: 10 });
  engine.go(listId);
  assert.equal(engine.status('a').levelDb, -3);
});

test('a level set by hand takes over from a running fade cue', () => {
  const a = audio('a', { volume: 0, loops: 0 });
  const f = createCue('fade', { id: 'f', target: 'a', duration: 4, volume: -40, stopTargetWhenDone: false });
  const { engine, listId, advance, handles } = setup([a, f]);
  engine.go(listId); engine.go(listId);
  advance(1);
  engine.setLiveLevel('a', 'volume', -3);
  assert.equal(engine.status('a').levelDb, -3);
  assert.equal(handles.get('a').volume, -3);
  advance(4);
  assert.equal(engine.status('a').levelDb, -3);
});

test('audio fade-out falls to silence exactly at the end', () => {
  const a = audio('a', { volume: -6, fadeOut: 4, fadeOutCurve: 'linear' });
  const { engine, listId, advance, handles } = setup([a], { a: 10 });
  engine.go(listId);
  advance(5.9);
  assert.equal(engine.status('a').levelDb, -6, 'full level before the fade-out');
  advance(2.1); // 8 s: halfway through the fade-out
  const mid = engine.status('a').levelDb;
  assert.ok(mid < -6 && mid > -60, `halfway level ${mid}`);
  assert.ok(handles.get('a').ramp, 'the fade was sent to the backend');
  advance(1.9);
  assert.ok(engine.status('a').levelDb < mid);
});

test('fade-out pauses, restarts after seeking back, and follows a level change', () => {
  const a = audio('a', { volume: 0, fadeOut: 2, fadeOutCurve: 'linear' });
  const { engine, listId, advance } = setup([a], { a: 10 });
  engine.go(listId);
  advance(9);
  engine.pauseAll();
  const held = engine.status('a').levelDb;
  assert.ok(held < 0 && held > -60);
  advance(3);
  assert.equal(engine.status('a').levelDb, held);
  engine.resumeAll();
  engine.seek('a', 2);
  advance(0.05);
  assert.equal(engine.status('a').levelDb, 0, 'seeking back before the fade-out restores the level');
  engine.setLiveLevel('a', 'volume', -10);
  advance(6.95); // 9 s: halfway through again
  const v = engine.status('a').levelDb;
  assert.ok(v < -10 && v > -60, `level ${v} fades from the new level`);
});

test('fade-out is skipped for endless loops, and fade-in hands over to it', () => {
  const loop = audio('a', { volume: 0, fadeOut: 2, loops: 0 });
  const s1 = setup([loop], { a: 3 });
  s1.engine.go(s1.listId);
  s1.advance(20);
  assert.equal(s1.engine.status('a').levelDb, 0);
  const both = audio('b', { volume: 0, fadeIn: 3, fadeInCurve: 'linear', fadeOut: 3, fadeOutCurve: 'linear' });
  const s2 = setup([both], { b: 4 });
  s2.engine.go(s2.listId);
  s2.advance(2);
  const peak = s2.engine.status('b').levelDb;
  s2.advance(1.5);
  assert.ok(s2.engine.status('b').levelDb < peak, 'the fade-out takes over from the fade-in');
});

test('broadcast cues call the studio, honour pre-wait and auto-continue, and survive studio errors', () => {
  const scene = createCue('broadcast', { id: 'b1', action: 'scene', scene: 'Wide', preWait: 1, continueMode: 'auto-continue' });
  const live = createCue('broadcast', { id: 'b2', action: 'golive', canvas: 'vertical' });
  const after = audio('after');
  const { engine, listId, plays, advance } = setup([scene, live, after]);
  const calls = [];
  engine.onBroadcast = (cue) => { calls.push([cue.action, cue.scene || cue.canvas]); if (cue.action === 'golive') throw new Error('no destinations'); };
  engine.go(listId);
  advance(0.5);
  assert.deepEqual(calls, []);
  advance(0.6);
  assert.deepEqual(calls, [['scene', 'Wide'], ['golive', 'vertical']]);
  assert.equal(engine.getPlayhead(listId), 'after');
  engine.go(listId);
  assert.deepEqual(plays(), ['after']);
});

test('broadcast cue names describe what they do', async () => {
  const { broadcastSummary, defaultCueName } = await import('../../src/show/model.js');
  assert.equal(defaultCueName(createCue('broadcast', { action: 'scene', scene: 'Interview' }), null), 'Scene: Interview');
  assert.equal(broadcastSummary(createCue('broadcast', { action: 'golive', canvas: 'horizontal' })), 'Go live (horizontal)');
  assert.equal(broadcastSummary(createCue('broadcast', { action: 'hide', source: 'Lower third' })), 'Hide Lower third');
  assert.equal(broadcastSummary(createCue('broadcast', { action: 'stoprecord' })), 'Stop recording');
});

test('shows with broadcast cues save and load', () => {
  const show = createShow();
  show.cueLists[0].cues = [createCue('broadcast', { action: 'show', source: 'Phone 2', canvas: 'vertical' })];
  const again = deserializeShow(serializeShow(show));
  const c = again.cueLists[0].cues[0];
  assert.equal(c.type, 'broadcast');
  assert.equal(c.source, 'Phone 2');
  assert.equal(c.canvas, 'vertical');
});
