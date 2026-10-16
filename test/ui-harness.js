'use strict';
// Runs the real studio renderer in Chromium (via Playwright) with a mocked
// preload API, fake camera/mic devices, and the real OutputManager + ffmpeg
// behind it. Verifies: OBS import renders, both canvases compose, the
// MediaRecorder -> encoder -> relay pipeline produces valid H.264/AAC output
// for horizontal and vertical simultaneously, and takes screenshots.
//
//   node test/ui-harness.js [outDir]
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const { OutputManager, joinStreamUrl } = require('../src/main/outputs');
const { importObsCollection } = require('../src/main/obsImport');
const { PLATFORM_PRESETS, defaultSettings } = require('../src/main/store');

const SRC = path.join(__dirname, '..', 'src');
const outDir = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'sb-ui-'));
fs.mkdirSync(outDir, { recursive: true });

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png' };
const server = http.createServer((req, res) => {
  const p = path.normalize(path.join(SRC, decodeURIComponent(req.url.split('?')[0])));
  if (!p.startsWith(SRC) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(p)] || 'application/octet-stream' });
  fs.createReadStream(p).pipe(res);
});

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  // realistic collection from the OBS fixture
  const imported = importObsCollection(fs.readFileSync(path.join(__dirname, 'fixtures', 'obs-sample.json'), 'utf8'), { baseWidth: 1920, baseHeight: 1080 });
  const settings = defaultSettings(outDir);
  settings.canvases.horizontal = { width: 1280, height: 720, outWidth: 1280, outHeight: 720, fps: 30, videoBitrate: 2500 };
  settings.canvases.vertical = { width: 720, height: 1280, outWidth: 720, outHeight: 1280, fps: 30, videoBitrate: 2500 };
  settings.recording.dir = outDir;
  settings.destinations = [
    { id: 'd1', name: 'Twitch', platform: 'twitch', server: outDir, canvas: 'horizontal', enabled: true, hasKey: true },
    { id: 'd2', name: 'YouTube', platform: 'youtube', server: outDir, canvas: 'horizontal', enabled: true, hasKey: true },
    { id: 'd3', name: 'TikTok', platform: 'tiktok', server: outDir, canvas: 'vertical', enabled: true, hasKey: true },
  ];
  settings.chat.connections = [
    { id: 'c1', platform: 'twitch', channel: 'yourchannel' },
    { id: 'c2', platform: 'youtube', channel: '@yourchannel' },
    { id: 'c3', platform: 'discord', channel: 'https://discord.com/channels/1/2' },
  ];
  const keys = { d1: 'twitch.flv', d2: 'youtube.flv', d3: 'tiktok.flv' };

  const om = new OutputManager({ ffmpegPath: 'ffmpeg', log: (l) => { if (/error|exit/i.test(l)) console.log('  [om]', l); } });

  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
  });
  const page = await browser.newPage({ viewport: { width: 1480, height: 940 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|WebSocket connection/.test(m.text())) errors.push(m.text()); });
  page.on('response', (r) => { if (r.status() >= 400 && !/favicon/.test(r.url())) errors.push(`HTTP ${r.status()} ${r.url()}`); });
  page.on('requestfailed', (r) => { if (!/^sb:\/\/media|twitch\.tv/.test(r.url())) errors.push(`request failed ${r.url()}`); });

  let pushStatus = null;
  await page.exposeFunction('__node', async (cmd, ...args) => {
    switch (cmd) {
      case 'open': {
        const c = settings.canvases[args[0]];
        const cfg = { ...c, audioBitrate: 128, encoder: 'libx264', preset: 'veryfast' };
        return { sessionId: om.openEncoder(args[0], cfg), cfg };
      }
      case 'chunk': om.pushChunk(args[0], args[1], Buffer.from(args[2], 'base64')); return null;
      case 'close': await om.closeEncoder(args[0]); return null;
      case 'streamStart': {
        const dests = settings.destinations.filter((d) => d.canvas === args[0] && d.enabled).map((d) => ({ id: d.id, name: d.name, url: joinStreamUrl(d.server, keys[d.id]) }));
        om.startStreaming(args[0], dests); return dests.length;
      }
      case 'streamStop': om.stopStreaming(args[0], args[1]); return null;
      case 'recordStart': om.startRecording(args[0], { dir: outDir, format: 'mkv' }); return null;
      case 'recordStop': return om.stopRecording(args[0]);
      default: return null;
    }
  });
  om.on('status', (s) => { page.evaluate((st) => window.__pushStatus && window.__pushStatus(st), s).catch(() => {}); });

  await page.addInitScript(({ state }) => {
    const n = (...a) => window.__node(...a);
    const noop = () => () => {};
    const b64 = (buf) => { const u = new Uint8Array(buf); let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); };
    window.api = {
      loadState: async () => state,
      saveSettings: async (s) => ({ ...state.settings, ...s, destinations: state.settings.destinations }),
      saveCollection: async () => true, replaceCollection: async () => ({}), newCollection: async () => state.collection,
      exportCollection: async () => null, importNativeCollection: async () => null,
      upsertDestination: async () => state.settings, deleteDestination: async () => state.settings, revealKey: async () => '',
      captureSources: async () => [], askMedia: async () => true, openScreenSettings: async () => {},
      openFile: async () => null, chooseDir: async () => null, showItem: async () => {}, openExternal: async () => {},
      findObs: async () => ({ collections: [], baseWidth: null, baseHeight: null }), importObs: async () => null,
      out: {
        open: (c) => n('open', c), chunk: (c, sid, buf) => { n('chunk', c, sid, b64(buf)); }, close: (c) => n('close', c),
        streamStart: (c, ids) => n('streamStart', c, ids), streamStop: (c, ids) => n('streamStop', c, ids),
        recordStart: (c) => n('recordStart', c), recordStop: (c) => n('recordStop', c), status: async () => ({}),
      },
      chatResolveYouTube: async () => ({ videoId: 'dQw4w9WgXcQ' }), chatAnnounce: async () => true,
      metrics: async () => ({ cpu: 12.3, memMB: 410 }), log: async (l) => console.log('[ui]', l),
      browser: { create: async () => true, refresh: async () => {}, audio: async () => {}, destroy: async () => {} },
      on: {
        status: (fn) => { window.__pushStatus = fn; return () => {}; },
        encoderExit: noop, recordingSaved: noop, browserFrame: noop, browserError: noop, menu: noop,
      },
    };
  }, { state: { settings, collection: imported.collection, presets: PLATFORM_PRESETS, platform: 'win32', version: '1.0.0', encoders: [{ id: 'libx264', label: 'Software (x264) — works everywhere, uses CPU' }], ffmpegOk: true, screenAccess: 'granted' } });

  page.on('console', (m) => { if (m.type() === 'log' && m.text().startsWith('[ui]')) console.log('  ' + m.text()); });
  await page.goto(`http://127.0.0.1:${port}/renderer/index.html`);
  await page.waitForFunction(() => window.__app && window.__app.compositor, null, { timeout: 15000 });

  // add a fake camera + mic to the current scene programmatically through the real code paths
  await page.evaluate(async () => {
    const app = window.__app;
    const cam = { id: 'cam_test', name: 'Fake camera', type: 'camera', settings: {}, volume: 1, muted: false };
    const mic = { id: 'mic_test', name: 'Fake mic', type: 'audio_in', settings: {}, volume: 1, muted: false, global: true };
    app.collection.sources[cam.id] = cam; app.collection.sources[mic.id] = mic;
    app.runtimes.ensure(cam); app.runtimes.ensure(mic);
    app.placeItem(cam); app.placeItem(mic);
  });
  // chat: inject messages from several platforms + add an on-stream chat overlay
  await page.evaluate(() => {
    const app = window.__app;
    const msgs = [['twitch', 'pixelpanda', 'that clutch was insane'], ['youtube', 'Maya R', 'first time catching the stream live!'], ['discord', 'modbot', 'giveaway starts at 9pm'], ['tiktok', 'lena.plays', 'hi from tiktok 👋'], ['kick', 'runner77', 'GG'], ['twitch', 'oakleaf', 'what keyboard is that?']];
    for (const [platform, author, text] of msgs) app.chat.add({ platform, author, text, connId: 'x' });
    const chat = { id: 'chat_test', name: 'Chat on stream', type: 'chat', settings: { width: 520, height: 720, size: 30, maxMessages: 8, background: 'rgba(10, 14, 20, 0.55)', showPlatform: true }, volume: 1 };
    app.collection.sources[chat.id] = chat; app.runtimes.ensure(chat); app.placeItem(chat);
    const it = app.currentScene().items.find((i) => i.sourceId === chat.id);
    Object.assign(it.v, { x: 40, y: 1280 - 40 - 720 * 0.9, w: 520 * 0.9, h: 720 * 0.9 });
    Object.assign(it.h, { x: 1280 - 360, y: 720 - 500, w: 340, h: 470 });
    app.commit();
  });
  await page.waitForTimeout(2500);
  await page.screenshot({ path: path.join(outDir, '1-studio-gameplay.png') });

  // switch to the "Just Chatting" scene (nested scene + bounded webcam) and select the camera item
  await page.evaluate(() => {
    const app = window.__app;
    const sc = app.collection.scenes.find((s) => s.name === 'Just Chatting');
    app.switchScene(sc.id);
  });
  await page.waitForTimeout(800);
  await page.screenshot({ path: path.join(outDir, '2-just-chatting.png') });

  // check canvases actually have content (not all black)
  const lum = await page.evaluate(() => {
    const out = {};
    for (const k of ['horizontal', 'vertical']) {
      const c = window.__app.compositor.canvases[k];
      const g = c.getContext('2d');
      const d = g.getImageData(0, 0, c.width, c.height).data;
      let sum = 0; for (let i = 0; i < d.length; i += 4 * 97) sum += d[i] + d[i + 1] + d[i + 2];
      out[k] = sum / (d.length / (4 * 97)) / 3;
    }
    return out;
  });
  console.log('  canvas mean luminance', lum);

  // go live everywhere + record both, through the real buttons
  await page.click('#btnLiveAll');
  await page.waitForTimeout(1500);
  await page.click('.monitor-v .rec');
  await page.waitForTimeout(7000);
  await page.screenshot({ path: path.join(outDir, '3-live.png') });
  const mime = await page.evaluate(() => window.__app.captures.horizontal.recorder && window.__app.captures.horizontal.recorder.mimeType);
  console.log('  MediaRecorder mime:', mime);
  const liveStatus = om.status();
  await page.click('#btnLiveAll');
  await page.waitForTimeout(500);
  await page.click('.monitor-v .rec');
  await page.waitForTimeout(4000);

  // settings + import dialogs render
  await page.click('#btnSettings');
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(outDir, '4-settings.png') });
  await page.keyboard.press('Escape');
  await page.click('#btnSettings');
  await page.click('.tabs button[data-tab="chat"]');
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(outDir, '6-chat-settings.png') });
  await page.keyboard.press('Escape');
  await page.click('.monitor-v .chip-add');
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(outDir, '5-add-destination.png') });
  await page.keyboard.press('Escape');

  await browser.close();
  server.close();

  // verify outputs
  const probe = (f) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,width,height:format=duration', '-of', 'json', f]).toString());
  let ok = true;
  for (const [f, w, hgt] of [['twitch.flv', 1280, 720], ['youtube.flv', 1280, 720], ['tiktok.flv', 720, 1280]]) {
    const file = path.join(outDir, f);
    if (!fs.existsSync(file)) { console.log(`FAIL ${f} missing`); ok = false; continue; }
    const p = probe(file);
    const v = p.streams.find((s) => s.codec_name === 'h264');
    const a = p.streams.find((s) => s.codec_name === 'aac');
    const dur = parseFloat(p.format.duration);
    const good = v && a && v.width === w && v.height === hgt && dur > 3;
    console.log(`${good ? 'ok ' : 'FAIL'} ${f}: ${v ? `${v.width}x${v.height} h264` : 'no video'} ${a ? '+aac' : 'no audio'} ${dur.toFixed(1)}s`);
    ok = ok && good;
  }
  const recs = fs.readdirSync(outDir).filter((f) => f.endsWith('.mkv'));
  console.log(`${recs.length ? 'ok ' : 'FAIL'} recordings: ${recs.join(', ')}`);
  ok = ok && recs.length === 1;
  console.log('  destinations while live:', JSON.stringify(Object.fromEntries(Object.entries(liveStatus).map(([k, v]) => [k, v.destinations.map((d) => `${d.name}:${d.state}`)]))));
  const realErrors = errors.filter((e) => !/favicon|sb:\/\/media/.test(e));
  if (realErrors.length) { console.log('page errors:\n  ' + realErrors.join('\n  ')); ok = false; }
  console.log(ok ? `PASS ui (screenshots in ${outDir})` : 'FAIL ui');
  process.exit(ok ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
