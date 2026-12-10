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

test('writes valid 24-bit WAV stems and a session file linking the videos', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stems-'));
  const m = new StemManager();
  const { folder } = m.open({ dir, base: '2026-12-10 21-04-11', sampleRate: 48000, startWall: 1000 });
  m.videoStarted({ canvas: 'horizontal', file: path.join(dir, '2026-12-10 21-04-11 Horizontal.mkv'), startWall: 1010 });
  m.addStem({ id: 'mic', name: 'Microphone', kind: 'audio_in', offsetMs: 12 });
  m.addStem({ id: 'mic2', name: 'Microphone', kind: 'audio_in', offsetMs: 0 });      // same name: gets a number
  const blk = new Float32Array(48000 * 2).fill(0.25);                                   // 1 s stereo
  m.chunk('mic', blk); m.chunk('mic', blk);
  await m.close({ events: [{ t: 0, id: 'mic', gain: 1, toStream: 1 }, { t: 500, id: 'mic', gain: 0, toStream: 1 }] });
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
  m.current.close({});
});

test('16-bit and 32-bit float stems have the right format fields', async () => {
  const { StemManager: SM, floatTo16, floatTo32f } = require('../src/main/stems');
  assert.equal(floatTo16(new Float32Array([1, -1, 0.5])).readInt16LE(0), 32767);
  assert.equal(floatTo32f(new Float32Array([0.25])).readFloatLE(0), 0.25);
  for (const [format, tag, bits] of [['wav16', 1, 16], ['wav32f', 3, 32], ['wav24', 1, 24]]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stems-'));
    const m = new SM();
    const { folder } = m.open({ dir, base: 'f', sampleRate: 48000, format });
    m.addStem({ id: 'a', name: 'A' });
    m.chunk('a', new Float32Array(480 * 2).fill(0.5));
    await m.close({});
    const wav = fs.readFileSync(path.join(folder, 'A.wav'));
    assert.equal(wav.readUInt16LE(20), tag, format); assert.equal(wav.readUInt16LE(34), bits, format);
    assert.equal(wav.readUInt32LE(40), 480 * 2 * (bits / 8), format);
    assert.equal(JSON.parse(fs.readFileSync(path.join(folder, 'session.json'), 'utf8')).bitDepth, bits);
  }
});

test('a source that comes back mid-recording gets its own file, same source id', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stems-'));
  const m = new StemManager();
  const { folder } = m.open({ dir, base: 'k', sampleRate: 48000 });
  m.addStem({ id: 'cam', key: 'cam#1', name: 'Camera' });
  m.addStem({ id: 'cam', key: 'cam#2', name: 'Camera', offsetMs: 5000 });
  m.chunk('cam#1', new Float32Array(4).fill(0.1)); m.chunk('cam#2', new Float32Array(8).fill(0.1));
  m.current.close({});
  const j = JSON.parse(fs.readFileSync(path.join(folder, 'session.json'), 'utf8'));
  assert.deepEqual(j.stems.map((s) => [s.id, s.file]), [['cam', 'Camera.wav'], ['cam', 'Camera 2.wav']]);
});

test('sample-rate and FLAC conversion uses ffmpeg when it is there', async (t) => {
  const { execFileSync } = require('child_process');
  let ff = null; try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); ff = 'ffmpeg'; } catch (e) { t.skip('ffmpeg not installed'); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stems-'));
  const m = new StemManager({ ffmpegPath: ff });
  const { folder } = m.open({ dir, base: 'c', sampleRate: 48000, format: 'flac24', targetRate: 44100 });
  m.addStem({ id: 'a', name: 'A' });
  const f = new Float32Array(48000 * 2); for (let i = 0; i < 48000; i++) { f[i * 2] = f[i * 2 + 1] = 0.3 * Math.sin(2 * Math.PI * 440 * i / 48000); }
  m.chunk('a', f);
  await m.close({});
  assert.ok(fs.existsSync(path.join(folder, 'A.flac'))); assert.ok(!fs.existsSync(path.join(folder, 'A.wav')));
  const j = JSON.parse(fs.readFileSync(path.join(folder, 'session.json'), 'utf8'));
  assert.equal(j.sampleRate, 44100); assert.equal(j.stems[0].file, 'A.flac'); assert.equal(j.complete, true);
});
