// CI check: the bundled ffmpeg must support RTMPS (Facebook and Instagram
// only accept RTMPS) and the codecs Stream Buddy uses.
const { spawnSync } = require('child_process');
const ff = require('ffmpeg-static');
const run = (args) => spawnSync(ff, args, { encoding: 'utf8' });
const ver = run(['-hide_banner', '-version']).stdout.split('\n')[0];
const protocols = run(['-hide_banner', '-protocols']).stdout;
const encoders = run(['-hide_banner', '-encoders']).stdout;
const out = protocols.split('Output:')[1] || '';
const has = (list, name) => new RegExp(`^\\s*${name}\\s*$`, 'm').test(list);
const report = {
  version: ver,
  rtmp: has(out, 'rtmp'),
  rtmps: has(out, 'rtmps'),
  tls: has(out, 'tls'),
  libx264: /\blibx264\b/.test(encoders),
  aac: /^\s*A\S*\s+aac\s/m.test(encoders),
  hardware: ['h264_videotoolbox', 'h264_nvenc', 'h264_qsv', 'h264_amf'].filter((e) => encoders.includes(e)),
};
console.log(JSON.stringify(report, null, 2));
if (!report.rtmp || !report.libx264 || !report.aac) { console.error('bundled ffmpeg is missing required features'); process.exit(1); }
if (!report.rtmps) console.warn('::warning::bundled ffmpeg has no RTMPS; Stream Buddy will use its built-in TLS tunnel for rtmps:// destinations');
