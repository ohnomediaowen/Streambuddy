'use strict';
// End-to-end test of the output pipeline using a WebM source similar to what
// MediaRecorder produces. Requires `ffmpeg` and `ffprobe` on PATH.
//   node test/pipeline.test.js
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { OutputManager, parseStats, joinStreamUrl, redact } = require('../src/main/outputs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-test-'));
const src = path.join(tmp, 'src.webm');

function probe(file) {
  const out = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,width,height:format=duration', '-of', 'json', file]);
  return JSON.parse(out.toString());
}

(async () => {
  // unit bits
  assert.strictEqual(joinStreamUrl('rtmp://a.rtmp.youtube.com/live2/', 'abcd-1234'), 'rtmp://a.rtmp.youtube.com/live2/abcd-1234');
  assert.ok(!redact('rtmp://live.twitch.tv/app/live_123456_secret').includes('secret'));
  const st = parseStats('frame=  120 fps= 30 q=23.0 size=    1024kB time=00:00:04.00 bitrate=2097.2kbits/s dup=1 drop=2 speed=1.0x');
  assert.strictEqual(st.fps, 30); assert.strictEqual(st.drop, 2); assert.strictEqual(st.bitrate, 2097.2);

  // 6s vertical-ish test pattern with audio, VP8/Opus WebM like MediaRecorder
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=540x960:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-t', '6', '-c:v', 'libvpx', '-b:v', '3M', '-deadline', 'realtime', '-c:a', 'libopus', '-f', 'webm', src]);
  const data = fs.readFileSync(src);

  const om = new OutputManager({ ffmpegPath: 'ffmpeg', log: () => {} });
  const statuses = [];
  om.on('status', (s) => statuses.push(s));

  om.startStreaming('vertical', [
    { id: 'a', name: 'File A', url: path.join(tmp, 'a.flv') },
    { id: 'b', name: 'File B', url: path.join(tmp, 'b.flv') },
    { id: 'bad', name: 'Broken', url: 'rtmp://127.0.0.1:1/app/key' },
  ]);
  const session = om.openEncoder('vertical', { width: 540, height: 960, fps: 30, videoBitrate: 2500, audioBitrate: 128, encoder: 'libx264' });

  // feed in ~250ms chunks at ~4x realtime
  const chunk = Math.ceil(data.length / 24);
  for (let i = 0; i < data.length; i += chunk) {
    om.pushChunk('vertical', session, data.subarray(i, i + chunk));
    if (i === chunk * 6) om.startRecording('vertical', { dir: tmp, format: 'mp4' }); // join mid-stream
    await new Promise((r) => setTimeout(r, 60));
  }
  await new Promise((r) => setTimeout(r, 2500));
  const mid = om.status().vertical;
  const saved = new Promise((r) => om.once('recording-saved', r));
  om.stopStreaming('vertical');
  const recPromise = om.stopRecording('vertical');
  await om.closeEncoder('vertical');
  const recFile = await recPromise;
  await saved;
  await new Promise((r) => setTimeout(r, 1500));

  for (const f of ['a.flv', 'b.flv']) {
    const p = probe(path.join(tmp, f));
    const codecs = p.streams.map((s) => s.codec_name).sort();
    assert.deepStrictEqual(codecs, ['aac', 'h264'], `${f} codecs`);
    const dur = parseFloat(p.format.duration);
    assert.ok(dur > 4.0, `${f} duration ${dur}`);
    console.log(`ok  ${f}: h264+aac, ${dur.toFixed(2)}s`);
  }
  assert.ok(recFile && recFile.endsWith('.mp4'), 'recording remuxed to mp4');
  const rp = probe(recFile);
  assert.strictEqual(rp.streams.find((s) => s.codec_name === 'h264').height, 960);
  const decodeErrs = require('child_process').spawnSync('ffmpeg', ['-v', 'error', '-i', recFile, '-f', 'null', '-']).stderr.toString();
  assert.strictEqual(decodeErrs.trim(), '', 'mid-stream recording starts on a keyframe');
  console.log(`ok  recording joined mid-stream, clean decode: ${path.basename(recFile)} ${parseFloat(rp.format.duration).toFixed(2)}s`);
  const bad = mid.destinations.find((d) => d.id === 'bad');
  assert.ok(['reconnecting', 'connecting'].includes(bad.state), `broken dest state ${bad.state}`);
  const good = mid.destinations.find((d) => d.id === 'a');
  console.log(`ok  broken destination isolated (state=${bad.state}); good destination state=${good.state}`);
  assert.ok(bad.message && !/key$/.test(bad.message), `broken destination reports why (redacted): ${bad.message}`);
  console.log(`ok  broken destination reports: ${bad.message}`);
  console.log('PASS pipeline');
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
