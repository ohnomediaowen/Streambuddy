'use strict';
const { spawn } = require('child_process');
const fs = require('fs');

function findFfmpeg() {
  if (process.env.STREAMBUDDY_FFMPEG) return process.env.STREAMBUDDY_FFMPEG;
  try {
    // eslint-disable-next-line global-require
    let p = require('ffmpeg-static');
    if (p) {
      p = p.replace('app.asar' + require('path').sep, 'app.asar.unpacked' + require('path').sep);
      if (fs.existsSync(p)) return p;
    }
  } catch (e) { /* not installed */ }
  return 'ffmpeg';
}

function run(ffmpeg, args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    let out = '';
    let p;
    try { p = spawn(ffmpeg, args, { windowsHide: true }); } catch (e) { resolve({ code: -1, out: e.message }); return; }
    const t = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('error', (e) => { clearTimeout(t); resolve({ code: -1, out: e.message }); });
    p.on('exit', (code) => { clearTimeout(t); resolve({ code, out }); });
  });
}

const LABELS = {
  libx264: 'Software (x264) — works everywhere, uses CPU',
  h264_videotoolbox: 'Apple VideoToolbox (hardware)',
  h264_nvenc: 'NVIDIA NVENC (hardware)',
  h264_qsv: 'Intel Quick Sync (hardware)',
  h264_amf: 'AMD AMF (hardware)',
};

// Returns the encoders that actually work on this machine, best first.
async function probeEncoders(ffmpeg) {
  const list = await run(ffmpeg, ['-hide_banner', '-encoders']);
  if (list.code !== 0) return { ok: false, error: list.out.slice(0, 500), encoders: [] };
  const candidates = process.platform === 'darwin'
    ? ['h264_videotoolbox']
    : process.platform === 'win32' ? ['h264_nvenc', 'h264_qsv', 'h264_amf'] : ['h264_nvenc', 'h264_qsv'];
  const working = [];
  for (const enc of candidates) {
    if (!new RegExp('\\b' + enc + '\\b').test(list.out)) continue;
    const test = await run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=1280x720:r=30',
      '-frames:v', '10', '-c:v', enc, '-b:v', '2000k', '-f', 'null', '-'], 10000);
    if (test.code === 0) working.push(enc);
  }
  if (/\blibx264\b/.test(list.out)) working.push('libx264');
  const prot = await run(ffmpeg, ['-hide_banner', '-protocols']);
  const outputs = (prot.out.split('Output:')[1] || '');
  const rtmps = /^\s*rtmps\s*$/m.test(outputs);
  return { ok: true, rtmps, encoders: working.map((id) => ({ id, label: LABELS[id] || id })) };
}

module.exports = { findFfmpeg, probeEncoders };
