// The stem recorder's worklet must hand over every sample, in order, interleaved L/R, with silence kept.
const { chromium } = require(process.env.PLAYWRIGHT_PATH || require('child_process').execSync('npm root -g').toString().trim() + '/playwright');
const http = require('http'), fs = require('fs'), path = require('path'), assert = require('node:assert/strict');
const srv = http.createServer((q, r) => { if (q.url.startsWith('/w.js')) { r.setHeader('content-type', 'text/javascript'); r.end(fs.readFileSync(path.join(__dirname, '../src/renderer/js/pcm-worklet.js'))); } else { r.setHeader('content-type', 'text/html'); r.end('<html></html>'); } });
srv.listen(0, async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${srv.address().port}/`);
    const out = await page.evaluate(async () => {
      const sr = 48000, secs = 1;
      const ac = new OfflineAudioContext(2, sr * secs, sr);
      await ac.audioWorklet.addModule('/w.js');
      const node = new AudioWorkletNode(ac, 'cs-pcm', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] });
      const chunks = []; node.port.onmessage = (e) => chunks.push(e.data);
      const osc = ac.createOscillator(); osc.frequency.value = 1000;
      const left = ac.createGain(); left.gain.value = 0.5;
      const merger = ac.createChannelMerger(2);
      osc.connect(left); left.connect(merger, 0, 0);            // left = tone, right = silence
      merger.connect(node); node.connect(ac.destination);
      osc.start();
      await ac.startRendering();
      await new Promise((r) => setTimeout(r, 100));
      const total = chunks.reduce((n, c) => n + c.length, 0);
      const all = new Float32Array(total); let o = 0; for (const c of chunks) { all.set(c, o); o += c.length; }
      let peakL = 0, peakR = 0; for (let i = 0; i < all.length; i += 2) { peakL = Math.max(peakL, Math.abs(all[i])); peakR = Math.max(peakR, Math.abs(all[i + 1])); }
      return { frames: total / 2, peakL, peakR, nChunks: chunks.length };
    });
    console.log(JSON.stringify(out));
    assert.ok(out.frames >= 48000 - 4096 && out.frames <= 48000, `frames ${out.frames}`);
    assert.ok(out.peakL > 0.45 && out.peakL <= 0.51, `left peak ${out.peakL}`);
    assert.equal(out.peakR, 0);
    console.log('pcm worklet ok');
  } finally { await browser.close(); srv.close(); }
});
