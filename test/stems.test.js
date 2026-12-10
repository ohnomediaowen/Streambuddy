const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { StemManager, floatTo24, wavHeader, safeName } = require('../src/main/stems');

test('24-bit conversion clamps and rounds', () => {
  const b = floatTo24(new Float32Array([0, 1, -1, 2, -2, 0.5]));
  const rd = (i) => b.readIntLE(i * 3, 3);
  assert.equal(rd(0), 0); assert.equal(rd(1), 8388607); assert.equal(rd(2), -8388607);
  assert.equal(rd(3), 8388607); assert.equal(rd(4), -8388607); assert.equal(rd(5), Math.round(0.5 * 8388607));
});

test('writes valid 24-bit WAV stems and a session file linking the videos', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stems-'));
  const m = new StemManager();
  const { folder } = m.open({ dir, base: '2026-12-10 21-04-11', sampleRate: 48000, startWall: 1000 });
  m.videoStarted({ canvas: 'horizontal', file: path.join(dir, '2026-12-10 21-04-11 Horizontal.mkv'), startWall: 1010 });
  m.addStem({ id: 'mic', name: 'Microphone', kind: 'audio_in', offsetMs: 12 });
  m.addStem({ id: 'mic2', name: 'Microphone', kind: 'audio_in', offsetMs: 0 });      // same name: gets a number
  const blk = new Float32Array(48000 * 2).fill(0.25);                                   // 1 s stereo
  m.chunk('mic', blk); m.chunk('mic', blk);
  m.close({ events: [{ t: 0, id: 'mic', gain: 1, toStream: 1 }, { t: 500, id: 'mic', gain: 0, toStream: 1 }] });
  const wav = fs.readFileSync(path.join(folder, 'Microphone.wav'));
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF'); assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wav.readUInt16LE(20), 1); assert.equal(wav.readUInt16LE(22), 2);
  assert.equal(wav.readUInt32LE(24), 48000); assert.equal(wav.readUInt16LE(34), 24);
  const dataBytes = 2 * 48000 * 2 * 3;
  assert.equal(wav.readUInt32LE(40), dataBytes); assert.equal(wav.length, 44 + dataBytes);
  assert.equal(wav.readIntLE(44, 3), Math.round(0.25 * 8388607));
  assert.ok(fs.existsSync(path.join(folder, 'Microphone 2.wav')));
  const j = JSON.parse(fs.readFileSync(path.join(folder, 'session.json'), 'utf8'));
  assert.equal(j.complete, true); assert.equal(j.sampleRate, 48000); assert.equal(j.stems.length, 2);
  assert.equal(j.stems[0].seconds, 2); assert.equal(j.stems[0].offsetMs, 12);
  assert.equal(j.videos[0].file, '2026-12-10 21-04-11 Horizontal.mkv');
  assert.equal(j.events.length, 2);
  // the recorder converted the video to MP4 after the session closed: the session file follows it
  m.videoSaved({ canvas: 'horizontal', file: path.join(dir, '2026-12-10 21-04-11 Horizontal.mp4') });
  assert.equal(JSON.parse(fs.readFileSync(path.join(folder, 'session.json'), 'utf8')).videos[0].file, '2026-12-10 21-04-11 Horizontal.mp4');
});

test('header is patched while recording so a crash leaves playable files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stems-'));
  const m = new StemManager();
  const { folder } = m.open({ dir, base: 'x', sampleRate: 44100 });
  m.addStem({ id: 'a', name: 'A/B:C' });
  m.chunk('a', new Float32Array(441 * 2));
  m.current.patchHeaders();                                                              // what the 5 s timer does
  const wav = fs.readFileSync(path.join(folder, 'A_B_C.wav'));
  assert.equal(wav.readUInt32LE(40), 441 * 2 * 3);
  assert.equal(safeName('  '), 'Audio');
  m.close({});
});
