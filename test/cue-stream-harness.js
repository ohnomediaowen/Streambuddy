'use strict';
// End-to-end check of the Cue Stream integration in Chromium (via Playwright), with the
// preload APIs mocked and the real phone server, output pipeline and ffmpeg behind them.
//
// Verifies: the show loads in the Show tab, a broadcast cue switches scenes, cue audio reaches
// the stream (measured in the encoded output), video cues draw into the Show video source, a
// phone (a second browser page with a fake camera) connects over HTTPS + WebRTC and becomes a
// source with a tally light, and program outputs open. Saves screenshots.
//
//   node test/cue-stream-harness.js [outDir]
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const { OutputManager, joinStreamUrl } = require('../src/main/outputs');
const { importObsCollection } = require('../src/main/obsImport');
const { PLATFORM_PRESETS, defaultSettings } = require('../src/main/store');
const { PhoneCams } = require('../src/main/phones');
const { createRemote } = require('../src/main/show/remote.cjs');

const SRC = path.join(__dirname, '..', 'src');
const FIX = path.join(__dirname, 'show', 'fixtures');
const outDir = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'cs-ui-'));
fs.mkdirSync(outDir, { recursive: true });

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.wav': 'audio/wav', '.webm': 'video/webm', '.json': 'application/json' };
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/media') {
    const f = u.searchParams.get('p');
    if (!f || !fs.existsSync(f)) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream', 'Access-Control-Allow-Origin': '*' });
    fs.createReadStream(f).pipe(res);
    return;
  }
  const p = path.normalize(path.join(SRC, decodeURIComponent(u.pathname)));
  if (!p.startsWith(SRC) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(p)] || 'application/octet-stream' });
  fs.createReadStream(p).pipe(res);
});

// A second origin for media, like sb://media is to the show's sb://app.
const other = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const f = u.searchParams.get('p');
  if (!f || !fs.existsSync(f)) { res.writeHead(404); res.end(); return; }
  const size = fs.statSync(f).size;
  const headers = { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream', 'Accept-Ranges': 'bytes' };
  if (u.pathname === '/cors') headers['Access-Control-Allow-Origin'] = '*';
  const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
  if (m && (m[1] || m[2])) {
    const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
    const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': String(end - start + 1) });
    fs.createReadStream(f, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, { ...headers, 'Content-Length': String(size) });
  fs.createReadStream(f).pipe(res);
});
let otherBase = '';

const results = [];
let ok = true;
function check(name, cond, detail = '') {
  results.push(`${cond ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  console.log(results[results.length - 1]);
  if (!cond) ok = false;
}

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  await new Promise((r) => other.listen(0, '127.0.0.1', r));
  otherBase = `http://127.0.0.1:${other.address().port}`;

  const imported = importObsCollection(fs.readFileSync(path.join(__dirname, 'fixtures', 'obs-sample.json'), 'utf8'), { baseWidth: 1920, baseHeight: 1080 });
  const settings = defaultSettings(outDir);
  settings.canvases.horizontal = { width: 1280, height: 720, outWidth: 1280, outHeight: 720, fps: 30, videoBitrate: 2500 };
  settings.canvases.vertical = { width: 720, height: 1280, outWidth: 720, outHeight: 1280, fps: 30, videoBitrate: 2500 };
  settings.recording.dir = outDir;
  settings.destinations = [
    { id: 'd1', name: 'YouTube', platform: 'youtube', server: outDir, canvas: 'horizontal', enabled: true, hasKey: true },
    { id: 'd2', name: 'Facebook', platform: 'facebook', server: outDir, canvas: 'horizontal', enabled: true, hasKey: true },
    { id: 'd3', name: 'TikTok', platform: 'tiktok', server: outDir, canvas: 'vertical', enabled: true, hasKey: true },
    { id: 'd4', name: 'Instagram', platform: 'instagram', server: outDir, canvas: 'vertical', enabled: true, hasKey: true },
  ];
  const keys = { d1: 'youtube.flv', d2: 'facebook.flv', d3: 'tiktok.flv', d4: 'instagram.flv' };
  const om = new OutputManager({ ffmpegPath: 'ffmpeg', log: (l) => { if (/error/i.test(l)) console.log('  [om]', l); } });

  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--disable-features=WebRtcHideLocalIpsWithMdns'],
  });
  // bypassCSP: the second media origin stands in for sb://media, which the show's CSP allows.
  const ctx = await browser.newContext({ viewport: { width: 1480, height: 940 }, bypassCSP: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|WebSocket connection|twitch|\/nocors\?/.test(m.text())) errors.push(m.text()); });

  // ---- phone server (real) ----
  const phoneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-phones-'));
  const phones = new PhoneCams({
    dir: phoneDir,
    log: () => {},
    send: (ch, payload) => { page.evaluate(([c, p]) => window.__push && window.__push(c, p), [ch, payload]).catch(() => {}); },
  });

  // The iPad remote's web server, wired to this page the way the main process wires it to the window.
  let showFrame = null;
  const remote = createRemote({
    rendererDir: path.join(SRC, 'show'),
    getWindow: () => ({ isDestroyed: () => false, webContents: { send: (ch, payload) => {
      if (ch === 'remote:action' && showFrame) showFrame.evaluate((a) => window.__cueline.remote.action(a), payload).catch(() => {});
    } } }),
  });
  await page.exposeFunction('__remoteFrame', (kind, bytes) => remote.setFrame(kind, bytes ? Uint8Array.from(bytes) : null));
  await page.exposeFunction('__node', async (cmd, ...args) => {
    switch (cmd) {
      case 'open': {
        const c = settings.canvases[args[0]];
        return { sessionId: om.openEncoder(args[0], { ...c, audioBitrate: 128, encoder: 'libx264', preset: 'veryfast' }), cfg: c };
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
      case 'phones:start': return phones.start({ port: 0, ...(args[0] || {}), port: 0 });
      case 'phones:stop': return phones.stop();
      case 'phones:info': return phones.info();
      case 'phones:answer': return phones.answer(args[0], args[1]);
      case 'phones:command': return phones.command(args[0], args[1]);
      case 'fileSize': try { return fs.statSync(args[0]).size; } catch (e) { return -1; }
      default: return null;
    }
  });
  om.on('status', (s) => { page.evaluate((st) => window.__pushStatus && window.__pushStatus(st), s).catch(() => {}); });

  await page.addInitScript(({ state, base }) => {
    // Show media in a plain browser: media://local/<path> becomes the harness's /media URL.
    globalThis.__cuelineMediaUrl = (p) => `${base}/media?p=${encodeURIComponent(p)}`;
    if (window.parent !== window) return; // the show frame uses the parent's bridge
    const n = (...a) => window.__node(...a);
    const noop = () => () => {};
    const listeners = {};
    window.__push = (ch, p) => { for (const fn of listeners[ch] || []) fn(p); };
    const on = (ch) => (fn) => { (listeners[ch] = listeners[ch] || []).push(fn); return () => {}; };
    const b64 = (buf) => { const u = new Uint8Array(buf); let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); };
    window.api = {
      loadState: async () => state,
      saveSettings: async (s) => { Object.assign(state.settings, s); return state.settings; },
      saveCollection: async () => true, replaceCollection: async () => ({}), newCollection: async () => state.collection,
      exportCollection: async () => null, importNativeCollection: async () => null,
      upsertDestination: async () => state.settings, deleteDestination: async () => state.settings, revealKey: async () => '',
      captureSources: async () => [], askMedia: async () => true, openScreenSettings: async () => {},
      openFile: async () => null, chooseDir: async () => null, showItem: async () => {}, openExternal: async (u) => { (window.__opened = window.__opened || []).push(u); },
      findObs: async () => ({ collections: [{ name: 'Main OBS scenes', file: 'a.json', source: 'obs' }], streamlabs: [{ name: 'Streamlabs Gaming', file: 'b.json', source: 'streamlabs' }, { name: 'Podcast', file: 'c.json', source: 'streamlabs' }], baseWidth: 1920, baseHeight: 1080 }), importObs: async () => null,
      out: {
        open: (c) => n('open', c), chunk: (c, sid, buf) => { n('chunk', c, sid, b64(buf)); }, close: (c) => n('close', c),
        streamStart: (c, ids) => n('streamStart', c, ids), streamStop: (c, ids) => n('streamStop', c, ids),
        recordStart: (c) => n('recordStart', c), recordStop: (c) => n('recordStop', c), status: async () => ({}),
      },
      chatResolveYouTube: async () => ({}), chatAnnounce: async () => true,
      metrics: async () => ({ cpu: 9, memMB: 380 }), log: async () => {},
      showReady: () => { window.__showReadyCalled = true; },
      phones: {
        start: (cfg) => n('phones:start', cfg), stop: () => n('phones:stop'), info: () => n('phones:info'),
        answer: (id, sdp) => n('phones:answer', id, sdp), command: (id, cmd) => { n('phones:command', id, cmd); },
      },
      browser: { create: async () => true, refresh: async () => {}, audio: async () => {}, destroy: async () => {} },
      titles: {
        status: async () => window.__titleStatus || { twitch: { connected: false }, youtube: { connected: false } },
        apply: async (title, platforms) => { (window.__titleCalls = window.__titleCalls || []).push({ title, platforms }); return platforms.map((p) => ({ platform: p, ok: true, message: `${p} title set` })); },
        connect: async () => ({ userCode: 'ABCD-1234', uri: 'https://www.twitch.tv/activate' }), cancel: async () => ({}), disconnect: async () => ({}),
      },
      on: {
        status: (fn) => { window.__pushStatus = fn; return () => {}; },
        encoderExit: noop, recordingSaved: noop, browserFrame: noop, browserError: noop, menu: on('menu'),
        phoneOffer: on('phones:offer'), phoneState: on('phones:state'), phoneGone: on('phones:gone'),
        titlesConnected: on('titles:connected'),
      },
    };
    // The show's bridge (window.cueline in the real app).
    const stub = {
      info: async () => ({ version: '2.0.0', platform: 'win32' }),
      exists: async (ps) => ps.map(() => false), initialFile: async () => null,
      videoState: async () => ({ open: false }), padState: async () => ({ open: false }), playlistState: async () => ({ open: false }),
      netConfigure: async () => ({ enabled: false, peers: [], addresses: [] }), netState: async () => ({ enabled: false, peers: [], addresses: [] }),
      remoteConfigure: async () => ({}), remoteInfo: async () => ({}),
      videoDisplays: async () => [], videoOpen: async () => ({ open: false }), videoClose: async () => ({ open: false }),
      readBinary: async (p) => new Uint8Array(await (await fetch(`${base}/media?p=${encodeURIComponent(p)}`)).arrayBuffer()),
      fileSize: (p) => n('fileSize', p), message: async () => 0, setTitle: async () => {},
      videoCmd: () => {}, padSend: () => {}, playlistSend: () => {}, netSend: () => {}, netStatus: () => {}, remoteState: () => {},
      remoteFrame: (kind, bytes) => window.__remoteFrame(kind, bytes ? Array.from(bytes) : null),
      pathForFile: () => '', closeNow: async () => {}, closeCancelled: async () => {}, nativeEdit: async () => {},
    };
    window.cueline = new Proxy(stub, {
      get: (t, k) => (k in t ? t[k] : (/^on[A-Z]/.test(String(k)) ? () => {} : async () => null)),
      ownKeys: (t) => Reflect.ownKeys(t), getOwnPropertyDescriptor: (t, k) => Reflect.getOwnPropertyDescriptor(t, k),
    });
  }, { state: { settings, collection: imported.collection, presets: PLATFORM_PRESETS, platform: 'win32', version: '2.0.0', encoders: [{ id: 'libx264', label: 'Software (x264)' }], ffmpegOk: true, screenAccess: 'granted' }, base });

  await page.goto(`${base}/renderer/index.html`);
  await page.waitForFunction(() => window.__app && window.__app.showHost && window.__app.showHost.ready, null, { timeout: 20000 });
  check('show loads inside the studio', true);
  check('studio told main the show is ready', await page.evaluate(() => !!window.__showReadyCalled));

  const showAudio = await page.evaluate(() => {
    const s = Object.values(window.__app.collection.sources).find((x) => x.type === 'show_audio');
    const r = s && window.__app.runtimes.get(s.id);
    return s && { id: s.id, global: s.global, ready: !!(r && r.ready), inMixer: !!document.querySelector(`canvas.meter[data-id="${s.id}"]`) };
  });
  check('Show audio source is added to the mixer automatically', !!(showAudio && showAudio.global && showAudio.ready && showAudio.inMixer), JSON.stringify(showAudio));

  // Build a show: broadcast (scene), audio, video, broadcast (hide), all in the show's own model.
  const frame = page.frame({ url: /show\/index\.html/ });
  await frame.evaluate(({ tone, clip }) => {
    const { S, engine } = window.__cueline;
    const list = S.show.cueLists[0];
    const mk = (type, extra) => ({ id: Math.random().toString(36).slice(2), type, number: '', name: '', notes: '', color: 'none', preWait: 0, postWait: 0, continueMode: 'none', armed: true, hotkey: '', ...extra });
    list.cues.push(
      mk('broadcast', { number: '1', action: 'scene', scene: 'Just Chatting', sceneId: '', canvas: 'both', source: '' }),
      mk('audio', { number: '2', file: tone, fileRelative: '', startTime: 0, endTime: 0, loops: 0, volume: 0, pan: 0, output: '', fadeIn: 0, fadeInCurve: 'scurve', fadeOut: 0, fadeOutCurve: 'scurve', fx: { enabled: false } }),
      mk('video', { number: '3', file: clip, fileRelative: '', startTime: 0, endTime: 0, loops: 0, volume: 0, mute: true, fit: 'contain', opacity: 1, fadeIn: 0, fadeOut: 0, layer: 1 }),
      mk('broadcast', { number: '4', action: 'golive', canvas: 'both', scene: '', sceneId: '', source: '' }),
    );
    window.__cueline.S.listId = list.id;
    engine.setPlayhead(list.id, list.cues[0].id);
  }, { tone: path.join(FIX, 'tone.wav'), clip: path.join(FIX, 'clip.webm') });
  await frame.evaluate(() => { const ev = new Event('resize'); window.dispatchEvent(ev); });

  // A Show video source in the "Just Chatting" scene, full frame.
  await page.evaluate(() => {
    const app = window.__app;
    const sc = app.collection.scenes.find((s) => s.name === 'Just Chatting');
    const src = { id: 'showvid', name: 'Show video', type: 'show_video', settings: {}, volume: 1, muted: false };
    app.collection.sources[src.id] = src;
    app.runtimes.ensure(src);
    app.switchScene(sc.id);
    app.placeItem(src);
    const it = sc.items.find((i) => i.sourceId === src.id);
    Object.assign(it.h, { x: 0, y: 0, w: 1280, h: 720, fit: 'contain' });
    Object.assign(it.v, { x: 0, y: 0, w: 720, h: 1280, fit: 'contain' });
    app.switchScene(app.collection.scenes[0].id);
    app.commit();
  });
  await page.waitForTimeout(800);
  const startScene = await page.evaluate(() => window.__app.currentScene().name);
  await page.waitForFunction(() => document.querySelector('#showBar .sb-name') && /Just Chatting/.test(document.querySelector('#showBar .sb-name').textContent), null, { timeout: 5000 }).catch(() => {});
  const barText = await page.textContent('#showBar .sb-next');
  check('studio cue bar shows the next cue', /Q1/.test(barText) && /Scene: Just Chatting/.test(barText), barText.trim());
  await page.screenshot({ path: path.join(outDir, '1-studio-with-cue-bar.png') });

  // The show's default is standby-then-GO: the first press arms Q1, the second runs it.
  await page.click('#showBar .sb-go');
  await page.waitForTimeout(400);
  const armed = await page.textContent('#showBar .sb-next');
  check('first GO puts the cue on standby', /Standby/.test(armed), armed.trim());
  // GO 1: broadcast cue switches the scene
  await page.click('#showBar .sb-go');
  await page.waitForTimeout(600);
  const sceneNow = await page.evaluate(() => window.__app.currentScene().name);
  check('broadcast cue switches the studio scene', startScene !== 'Just Chatting' && sceneNow === 'Just Chatting', `${startScene} → ${sceneNow}`);

  // GO 2 + 3 (Space from the studio): audio + video cues
  await page.focus('#sceneList');
  await page.keyboard.press('Space');
  await page.waitForTimeout(400);
  await page.keyboard.press('Space');
  await page.waitForTimeout(2500);
  const meters = await page.evaluate((id) => {
    const a = window.__app.audio;
    let peak = 0;
    for (let i = 0; i < 5; i++) peak = Math.max(peak, a.meter(id));
    return { show: peak };
  }, showAudio.id);
  check('cue audio reaches the studio mixer', meters.show > 0.3, `meter ${meters.show.toFixed(2)}`);
  const stage = await page.evaluate(() => {
    const st = window.__app.showHost.stage;
    st.lastRender = 0; st.render();
    const g = st.canvas.getContext('2d');
    const d = g.getImageData(0, 0, st.canvas.width, st.canvas.height).data;
    let lit = 0, n = 0;
    for (let i = 3; i < d.length; i += 4 * 211) { n++; if (d[i] > 0) lit++; }
    return { layers: st.layers.size, coverage: lit / n };
  });
  check('video cue plays into the Show video source', stage.layers === 1 && stage.coverage > 0.3, JSON.stringify(stage));
  const running = await page.textContent('#showBar .sb-running');
  check('studio cue bar lists running cues', /Q2/.test(running) && /Q3/.test(running), running.trim());
  await page.screenshot({ path: path.join(outDir, '2-studio-running-cues.png') });

  // ---- playlist: tracks stream from disk with crossOrigin, from another origin (as sb://media is
  // to the show's sb://app). Without CORS every track showed "Error"; with it they load. ----
  const plCheck = async (mediaBase) => frame.evaluate(async ({ tone, mediaBase }) => {
    globalThis.__cuelineMediaUrl = (p) => `${mediaBase}?p=${encodeURIComponent(p)}`;
    const { plHost, plAudio, S } = window.__cueline;
    plAudio.forget(tone);
    const list = S.show.playlists.lists[0];
    list.tracks.length = 0;
    plHost.handle({ type: 'add', listId: list.id, paths: [tone] });
    const cue = { type: 'audio', file: tone };
    await plAudio.ensureLoaded(cue).catch(() => {});
    return { error: plAudio.fileError(cue), duration: plAudio.getDuration(cue) };
  }, { tone: path.join(FIX, 'tone.wav'), mediaBase });
  const noCors = await plCheck(`${otherBase}/nocors`);
  check('playlist: cross-origin media without CORS fails (the old bug)', !!noCors.error, JSON.stringify(noCors));
  const withCors = await plCheck(`${otherBase}/cors`);
  check('playlist: tracks load from the CORS-enabled media URL', !withCors.error && withCors.duration > 0.5, JSON.stringify(withCors));
  await frame.evaluate(() => window.__cueline.plHost.transport({ op: 'play' }));
  await page.waitForTimeout(1200);
  const plStatus = await frame.evaluate(() => { const st = window.__cueline.plHost.status(); return { playing: st.playing, meter: window.__cueline.plAudio.meter() }; });
  check('playlist plays', plStatus.playing && plStatus.meter > -40 && plStatus.meter !== null, JSON.stringify(plStatus));
  await frame.evaluate(() => window.__cueline.plHost.transport({ op: 'stopNow' }));

  // ---- video pad: takes the program feed, its sound uses the pad's routing, then cuts back ----
  // Share of program pixels that are clearly red (the clip), on both canvases.
  const programLit = () => page.evaluate(() => {
    let red = 0; let n = 0;
    for (const c of Object.values(window.__app.compositor.canvases)) {
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      for (let i = 0; i < d.length; i += 4 * 997) { n++; if (d[i] > 180 && d[i + 1] < 60 && d[i + 2] < 60) red++; }
    }
    return Math.round((red / n) * 100);
  });
  // A solid red clip with a tone, so the program change is unmistakable.
  const redClip = path.join(outDir, 'red-clip.webm');
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=640x360:d=4:r=25', '-f', 'lavfi', '-i', 'sine=f=660:d=4', '-shortest', '-c:v', 'libvpx', '-b:v', '300k', '-c:a', 'libopus', redClip]);
  await frame.evaluate(({ clip, mediaBase }) => {
    globalThis.__cuelineMediaUrl = (p) => `${mediaBase}?p=${encodeURIComponent(p)}`;
    const { S, padHost } = window.__cueline;
    const pad = S.show.soundPad.banks[0].pads[0];
    Object.assign(pad, { file: clip, fadeOut: 0, output: '' });
    padHost.loadAll();
  }, { clip: redClip, mediaBase: `${otherBase}/cors` });
  await page.waitForTimeout(1200);
  const before = await programLit();
  await frame.evaluate(() => { const { S, padHost } = window.__cueline; padHost.press(S.show.soundPad.banks[0].pads[0].id); });
  await page.waitForTimeout(1200);
  const during = await page.evaluate(() => { const t = window.__app.showHost.programTakes() || []; return { takes: t.length, ready: t[0] && t[0].el.readyState }; });
  during.padMeter = await frame.evaluate(() => window.__cueline.padAudio.meter());
  const lit = await programLit();
  await page.screenshot({ path: path.join(outDir, '2b-video-pad-on-program.png') });
  check('video pad takes the program feed, its sound on the pad bus', during.padMeter > -40 && during.takes === 1 && during.ready >= 2 && lit > before + 40, JSON.stringify({ ...during, redBefore: before, redDuring: lit }));
  await frame.evaluate(() => { const { S, padHost } = window.__cueline; padHost.stopPad(S.show.soundPad.banks[0].pads[0].id); });
  await page.waitForTimeout(400);
  const after = await page.evaluate(() => (window.__app.showHost.programTakes() || []).length);
  const back = await programLit();
  check('stopping the video pad cuts back to the scene', after === 0 && Math.abs(back - before) <= 3, JSON.stringify({ takes: after, redAfter: back }));

  // ---- smooth video: every drawn video is in the page, plays at 1.00×, frames paced evenly ----
  await page.waitForTimeout(3500);
  const health = await page.evaluate(() => { const r = window.__app.videoReport(); return { hosted: document.querySelectorAll('#videoHost video').length, rows: r.rows.map((x) => [x.name, x.speed == null ? null : +x.speed.toFixed(2)]), fps: r.render && +r.render.fps.toFixed(1), target: r.target, gapP95: r.render && +r.render.gapP95.toFixed(1) }; });
  const speeds = health.rows.map((x) => x[1]).filter((x) => x != null);
  check('videos the studio draws are in the page and play at normal speed', health.hosted >= 1 && speeds.length >= 1 && speeds.every((v) => v > 0.9 && v < 1.1), JSON.stringify(health));
  check('program frames are paced at the canvas frame rate', health.fps > health.target * 0.85, JSON.stringify({ fps: health.fps, target: health.target, gapP95: health.gapP95 }));
  await page.click('#btnDiag');
  await page.waitForTimeout(1300);
  await page.screenshot({ path: path.join(outDir, '2e-video-diagnostics.png') });
  check('video diagnostics opens from the status bar', await page.evaluate(() => /Video diagnostics/.test(document.querySelector('.modal')?.textContent || '')));
  await page.keyboard.press('Escape');

  // ---- moving things that sit under other layers ----
  const layerInfo = () => page.evaluate(() => {
    const app = window.__app;
    const sc = app.collection.scenes.find((x) => x.id === app.collection.currentSceneId);
    const names = (it) => app.collection.sources[it.sourceId].name;
    const sel = app.selectedItem();
    return { sel: sel ? names(sel) : null, items: sc.items.map((it) => ({ name: names(it), x: Math.round(it.h.x), y: Math.round(it.h.y), locked: !!it.locked })) };
  });
  const box = await page.locator('.monitor[data-key="horizontal"] canvas.overlay').boundingBox();
  // Gameplay (a nested scene) sits under the full-frame Show video. Where is it on screen?
  const cam = await page.evaluate(() => {
    const app = window.__app;
    const sc = app.collection.scenes.find((x) => x.id === app.collection.currentSceneId);
    const it = sc.items.find((i) => app.collection.sources[i.sourceId].name === 'Gameplay');
    const W = app.compositor.canvases.horizontal.width;
    return { id: it.id, cx: (it.h.x + it.h.w / 2) / W, cy: (it.h.y + it.h.h / 2) / app.compositor.canvases.horizontal.height };
  });
  const at = { x: box.x + box.width * cam.cx, y: box.y + box.height * cam.cy };
  await page.mouse.click(at.x, at.y);
  const top = (await layerInfo()).sel;
  await page.keyboard.down('Alt'); await page.mouse.click(at.x, at.y); await page.keyboard.up('Alt');
  const below = (await layerInfo()).sel;
  check('Alt-click picks the next layer down', top === 'Show video' && below === 'Gameplay', `${top} → ${below}`);
  const camBefore = (await layerInfo()).items.find((i) => i.name === 'Gameplay');
  await page.mouse.move(at.x, at.y); await page.mouse.down(); await page.mouse.move(at.x + 40, at.y + 25, { steps: 6 }); await page.mouse.up();
  const camAfter = (await layerInfo()).items.find((i) => i.name === 'Gameplay');
  check('the selected item drags even under a full-frame layer', camAfter.x > camBefore.x + 20 && camAfter.y > camBefore.y + 10, `${camBefore.x},${camBefore.y} → ${camAfter.x},${camAfter.y}`);
  // Lock the top layer: plain clicks now go through it.
  await page.evaluate(() => { const app = window.__app; const sc = app.collection.scenes.find((x) => x.id === app.collection.currentSceneId); for (const it of sc.items) if (app.collection.sources[it.sourceId].name === 'Show video') it.locked = true; app.select(null); app.commit(); });
  await page.mouse.click(at.x + 40, at.y + 25);
  const through = (await layerInfo()).sel;
  check('clicks go through a locked layer', through === 'Gameplay', through);
  await page.mouse.click(at.x + 40, at.y + 25, { button: 'right' });
  const menu = await page.$$eval('.ctx-menu button', (bs) => bs.map((b) => b.textContent).filter((t) => /Select /.test(t)));
  check('right-click lists every layer under the pointer', menu.length >= 2, menu.join(' | '));
  await page.keyboard.press('Escape'); await page.evaluate(() => document.querySelectorAll('.ctx-menu').forEach((m) => m.remove()));
  await page.evaluate(() => { const app = window.__app; const sc = app.collection.scenes.find((x) => x.id === app.collection.currentSceneId); for (const it of sc.items) it.locked = false; app.commit(); });

  // ---- layer order per canvas: vertical can stack differently from horizontal ----
  const orders = () => page.evaluate(() => {
    const app = window.__app;
    const sc = app.editScene();
    const nm = (it) => app.collection.sources[it.sourceId].name;
    const L = (k) => (k === 'vertical' && Array.isArray(sc.vOrder)
      ? [...sc.vOrder.map((id) => sc.items.find((i) => i.id === id)).filter(Boolean), ...sc.items.filter((i) => !sc.vOrder.includes(i.id))]
      : sc.items).map(nm);
    return { h: L('horizontal'), v: L('vertical'), list: [...document.querySelectorAll('#sourceList .row-item .name')].map((e) => e.textContent) };
  });
  const o0 = await orders();
  await page.click('.order-for .ord-vertical');
  const bottomV = o0.v[0];
  await page.evaluate((name) => { const app = window.__app; const it = app.editScene().items.find((i) => app.collection.sources[i.sourceId].name === name); app.select(it.id); }, bottomV);
  await page.click('#srcUp');
  const o1 = await orders();
  check('moving a layer on the vertical canvas leaves horizontal alone', o1.v[1] === bottomV && o1.h.join('|') === o0.h.join('|'), `H ${o1.h.join(',')} · V ${o1.v.join(',')}`);
  check('the Sources list shows the vertical stack when vertical is picked', o1.list.join('|') === [...o1.v].reverse().join('|'));
  await page.click('.order-for .ord-horizontal');
  const rows = page.locator('#sourceList .row-item');
  const nRows = await rows.count();
  const topName = (await orders()).list[0];
  await rows.nth(0).dragTo(rows.nth(nRows - 1), { targetPosition: { x: 20, y: 24 } });
  const o2 = await orders();
  check('dragging a row in the Sources list restacks the horizontal canvas', o2.h[0] === topName && o2.v.join('|') === o1.v.join('|'), `H ${o2.h.join(',')} · V ${o2.v.join(',')}`);
  await page.screenshot({ path: path.join(outDir, '1c-layer-order.png') });
  // Restore the original horizontal order and let vertical follow it again for the rest of the run.
  await page.evaluate((names) => { const app = window.__app; const sc = app.editScene(); sc.items.sort((a, b) => names.indexOf(app.collection.sources[a.sourceId].name) - names.indexOf(app.collection.sources[b.sourceId].name)); delete sc.vOrder; app.select(null); app.commit(); }, o0.h);

  // ---- lists keep their place; Edit menu works in the Studio ----
  const homeScn = await page.evaluate(() => window.__app.collection.currentSceneId);
  await page.evaluate(() => { const app = window.__app; for (let i = 0; i < 14; i++) app.collection.scenes.push({ id: `extra${i}`, name: `Extra ${i}`, items: [] }); for (let i = 0; i < 14; i++) app.collection.sources[`extra${i}`] = { id: `extra${i}`, name: `Extra ${i}`, type: 'scene', settings: {} }; app.commit(); });
  const scrolled = await page.evaluate(async () => {
    const ul = document.getElementById('sceneList');
    ul.scrollTop = 9999;
    const before = ul.scrollTop;
    const last = [...ul.querySelectorAll('.row-item')].pop();
    last.click();
    await new Promise((r) => setTimeout(r, 200));
    window.__app.renderAll();
    return { before, after: ul.scrollTop };
  });
  check('clicking a scene low in the list doesn’t jump the list to the top', scrolled.before > 0 && Math.abs(scrolled.after - scrolled.before) < 2, JSON.stringify(scrolled));
  await page.locator('#sceneList .row-item').last().click();
  const nScenes0 = await page.evaluate(() => window.__app.collection.scenes.length);
  await page.evaluate(() => { window.__app.showHost.onMenu('copy'); window.__app.showHost.onMenu('paste'); });
  const pasted1 = await page.evaluate(() => ({ n: window.__app.collection.scenes.length, cur: window.__app.editScene().name, tab: window.__app.tab }));
  check('Edit › Copy / Paste on the Scenes list adds a copy of the scene', pasted1.n === nScenes0 + 1 && /copy/.test(pasted1.cur) && pasted1.tab === 'studio', JSON.stringify(pasted1));
  await page.evaluate(() => window.__app.showHost.onMenu('duplicate'));
  const dup1 = await page.evaluate(() => ({ n: window.__app.collection.scenes.length, tab: window.__app.tab }));
  check('Edit › Duplicate in the Studio duplicates the scene (and stays in the Studio)', dup1.n === nScenes0 + 2 && dup1.tab === 'studio', JSON.stringify(dup1));
  await page.evaluate((home) => { const app = window.__app; app.collection.scenes = app.collection.scenes.filter((s) => !/^extra|copy/.test(s.id) && !/Extra|copy/.test(s.name)); for (const k of Object.keys(app.collection.sources)) if (/^extra/.test(k) || (app.collection.sources[k].type === 'scene' && !app.collection.scenes.some((s) => s.id === k))) delete app.collection.sources[k]; app.collection.currentSceneId = home; app.collection.previewSceneId = home; app.pickScene(home); app.commit(); }, homeScn);
  const srcDup = await page.evaluate(async () => {
    const app = window.__app;
    const it = app.editScene().items.find((i) => app.collection.sources[i.sourceId].type !== 'scene');
    app.select(it.id);
    app.editFocus = 'sources';
    const n0 = app.editScene().items.length;
    app.showHost.onMenu('duplicate');
    const n1 = app.editScene().items.length;
    const copy = app.editScene().items[app.editScene().items.length - 1];
    const res = { n0, n1, separate: copy.sourceId !== it.sourceId, tab: app.tab };
    app.removeItem(copy);
    return res;
  });
  check('Edit › Duplicate on a source adds a separate copy', srcDup.n1 === srcDup.n0 + 1 && srcDup.separate && srcDup.tab === 'studio', JSON.stringify(srcDup));

  // ---- audio: filters, advanced properties, doubled-sound check ----
  const aud = await page.evaluate(async () => {
    const app = window.__app;
    const ch = app.mixerChannels().find((c) => app.audio.channels.has(c.src.id));
    if (!ch) return { none: true };
    const src = ch.src;
    src.filters = [{ id: 'f1', type: 'compressor', enabled: true, ratio: 4, threshold: -20, attack: 5, release: 80, output: 2 }, { id: 'f2', type: 'noise_gate', enabled: true, open: -30, close: -40, attack: 10, hold: 100, release: 100 }, { id: 'f3', type: 'eq3', enabled: true, low: 3, mid: 0, high: -2 }];
    src.audio = { mono: true, balance: -0.5, syncMs: 120 };
    app.commit();
    await new Promise((r) => setTimeout(r, 900));
    app.renderMixer();
    const c = app.audio.channels.get(src.id);
    return {
      name: src.name, filters: c ? c.filters.length : -1, gate: app.audio.gateReady,
      delay: c ? +c.delay.delayTime.value.toFixed(3) : null, mono: c ? c.mono.channelCount : null, pan: c && c.pan.pan ? +c.pan.pan.value.toFixed(2) : null,
      fx: !!document.querySelector(`#mixerList .channel[data-key="${src.id}"] .pill-fx`),
    };
  });
  check('audio filters build in the engine (compressor, noise gate, EQ)', aud.filters === 3, JSON.stringify(aud));
  check('noise gate runs as an AudioWorklet', aud.gate === true, JSON.stringify(aud));
  check('mono, balance and sync offset reach the engine; mixer shows FX', aud.mono === 1 && aud.pan === -0.5 && aud.delay > 0.1 && aud.fx, JSON.stringify(aud));
  await page.click('#btnAdvAudio');
  await page.waitForSelector('.aap-table tbody tr');
  await page.screenshot({ path: path.join(outDir, '1h-advanced-audio.png') });
  const rowIdx = await page.evaluate(() => { const app = window.__app; const id = app.mixerChannels().find((c) => app.audio.channels.has(c.src.id)).src.id; return Object.values(app.collection.sources).filter((s) => app.isAudioSource(s)).findIndex((s) => s.id === id); });
  await page.selectOption(`.aap-table tbody tr:nth-child(${rowIdx + 1}) select`, 'monitor');
  const monOnly = await page.evaluate(() => { const app = window.__app; const src = app.mixerChannels().find((c) => app.audio.channels.has(c.src.id)).src; const c = app.audio.channels.get(src.id); return { mode: src.monitoring, toStream: c.toStream.gain.value }; });
  await page.waitForTimeout(150);
  const monOnly2 = await page.evaluate(() => { const app = window.__app; const src = app.mixerChannels().find((c) => app.audio.channels.has(c.src.id)).src; return app.audio.channels.get(src.id).toStream.gain.value; });
  check('Monitor Only takes a source off the stream', monOnly.mode === 'monitor' && monOnly2 < 0.05, JSON.stringify({ ...monOnly, later: monOnly2 }));
  await page.keyboard.press('Escape');
  await page.evaluate(() => { const app = window.__app; const src = app.mixerChannels().find((c) => app.audio.channels.has(c.src.id)).src; app.audio && null; src.monitoring = 'off'; src.monitor = false; app.commit(); });
  const fltId = await page.evaluate(() => { const app = window.__app; return app.mixerChannels().find((c) => app.audio.channels.has(c.src.id)).src.id; });
  await page.click(`#mixerList .channel[data-key="${fltId}"] .pill-fx`);
  await page.waitForSelector('.flt-item');
  await page.screenshot({ path: path.join(outDir, '1i-audio-filters.png') });
  await page.keyboard.press('Escape');
  const dbl = await page.evaluate(() => {
    const app = window.__app;
    const ids = [];
    for (const [type, name, settings] of [['audio_out', 'Desktop audio', {}], ['show_audio', 'Show audio', { bus: 'all' }], ['show_audio', 'Playlist only', { bus: 'playlist' }]]) {
      const id = `dbl_${type}_${ids.length}`;
      app.collection.sources[id] = { id, name, type, settings, volume: 1, muted: false, global: true };
      ids.push(id);
    }
    app.runtimes.sync(app.collection);
    app.commit();
    app.renderMixer();
    const warns = [...document.querySelectorAll('#mixerList .mix-warn')].map((w) => w.textContent);
    return { warns, ids };
  });
  check('mixer warns when the same sound goes out twice (Desktop audio + show audio, two show buses)', dbl.warns.length >= 2 && /twice/.test(dbl.warns.join(' ')), dbl.warns.join(' || '));
  await page.screenshot({ path: path.join(outDir, '1j-doubled-audio-warning.png') });
  await page.evaluate((ids) => { const app = window.__app; for (const id of ids) { delete app.collection.sources[id]; app.runtimes.remove(id); } const src = app.mixerChannels().find((c) => app.audio.channels.has(c.src.id)) && app.mixerChannels().find((c) => app.audio.channels.has(c.src.id)).src; if (src) { src.filters = []; src.audio = {}; } app.commit(); }, dbl.ids);

  // ---- copy sources from one scene to another ----
  const sceneIds = await page.evaluate(() => window.__app.collection.scenes.map((s) => s.id));
  const homeId = await page.evaluate(() => window.__app.editScene().id);
  const otherId = sceneIds.find((id) => id !== homeId);
  const copied = await page.evaluate(() => { const app = window.__app; const it = app.editScene().items.find((i) => app.collection.sources[i.sourceId].type !== 'scene'); app.select(it.id); return { src: it.sourceId, h: it.h }; });
  await page.locator('#sourceList').click({ position: { x: 5, y: 5 } }).catch(() => {});
  await page.evaluate(() => document.activeElement && document.activeElement.blur && document.activeElement.blur());
  await page.keyboard.press('Control+c');
  await page.evaluate((id) => window.__app.pickScene(id), otherId);
  await page.keyboard.press('Control+v');
  await page.keyboard.press('Control+Shift+v');
  const pasted = await page.evaluate(({ id, src }) => {
    const app = window.__app;
    const sc = app.collection.scenes.find((s) => s.id === id);
    const same = sc.items.filter((i) => i.sourceId === src);
    const name = app.collection.sources[src].name;
    const copies = sc.items.filter((i) => i.sourceId !== src && app.collection.sources[i.sourceId].name.startsWith(name) && app.collection.sources[i.sourceId].type === app.collection.sources[src].type);
    return { same: same.length, sameBox: same[0] && same[0].h, copies: copies.length, n: sc.items.length };
  }, { id: otherId, src: copied.src });
  check('Ctrl+C / Ctrl+V pastes the same source into another scene, at the same place', pasted.same === 1 && pasted.sameBox && Math.round(pasted.sameBox.x) === Math.round(copied.h.x) && Math.round(pasted.sameBox.w) === Math.round(copied.h.w), JSON.stringify(pasted.sameBox && { x: pasted.sameBox.x, w: pasted.sameBox.w }));
  check('Ctrl+Shift+V pastes a separate copy', pasted.copies === 1);
  // Copy to several scenes at once from the right-click menu.
  await page.evaluate((id) => window.__app.pickScene(id), homeId);
  const third = await page.evaluate(() => {
    const app = window.__app;
    const it = app.editScene().items.find((i) => app.collection.sources[i.sourceId].type === 'text' || app.collection.sources[i.sourceId].type === 'image' || app.collection.sources[i.sourceId].type === 'color') || app.editScene().items[0];
    app.copyToScenesDialog(it);
    return it.sourceId;
  });
  await page.waitForSelector('.modal .scene-picks input');
  const picks = page.locator('.modal .scene-picks input');
  const nPicks = await picks.count();
  for (let i = 0; i < nPicks; i++) await picks.nth(i).check();
  await page.screenshot({ path: path.join(outDir, '1d-copy-to-scenes.png') });
  await page.click('.modal .btn-primary');
  const spread = await page.evaluate((src) => window.__app.collection.scenes.filter((s) => s.items.some((i) => i.sourceId === src)).length, third);
  check('Copy to other scenes adds it to every scene picked', spread >= Math.min(nPicks + 1, sceneIds.length) - 0, `${spread} scenes`);

  // ---- pop-out program window ----
  const [pop] = await Promise.all([ctx.waitForEvent('page'), page.click('#btnPopout')]);
  await pop.waitForTimeout(800);
  const popInfo = await pop.evaluate(() => {
    const c = document.querySelector('canvas');
    if (!c) return null;
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let lit = 0;
    for (let i = 0; i < d.length; i += 4 * 97) if (d[i] + d[i + 1] + d[i + 2] > 30) lit++;
    return { w: c.width, h: c.height, lit };
  });
  const progSize = await page.evaluate(() => ({ w: window.__app.compositor.canvases.horizontal.width, h: window.__app.compositor.canvases.horizontal.height }));
  check('Pop out opens a window showing the horizontal program', !!popInfo && popInfo.w === progSize.w && popInfo.h === progSize.h && popInfo.lit > 50, JSON.stringify(popInfo));
  await pop.screenshot({ path: path.join(outDir, '1e-popout-program.png') });
  await pop.close();

  // ---- audio inputs: pick them from the mixer ----
  await page.click('.mixer-add .btn:first-child');
  await page.waitForSelector('.ctx-menu button');
  const inputs = await page.$$eval('.ctx-menu button', (bs) => bs.map((b) => b.textContent));
  await page.click('.ctx-menu button >> nth=0');
  await page.waitForTimeout(600);
  const ain = await page.evaluate(() => {
    const app = window.__app;
    const s = Object.values(app.collection.sources).filter((x) => x.type === 'audio_in' && x.global).pop();
    const r = s && app.runtimes.get(s.id);
    const sel = s && [...document.querySelectorAll('select.ch-device')].find((x) => x.getAttribute('aria-label').startsWith(s.name));
    return s && { name: s.name, ready: !!(r && r.ready), picker: !!sel, options: sel ? sel.options.length : 0 };
  });
  check('Add audio input lists the computer’s inputs and adds one to the mixer', inputs.length >= 1 && !!ain && ain.ready && ain.picker, `${inputs.join(' | ')} → ${JSON.stringify(ain)}`);
  await page.screenshot({ path: path.join(outDir, '1f-audio-inputs.png') });

  // ---- stream title before going live ----
  await page.evaluate(() => { window.__titleStatus = { twitch: { connected: false }, youtube: { connected: true, name: 'ONRS' } }; window.__realStart = window.__app.captures.horizontal.startStreaming; const c = window.__app.captures.horizontal; c.startStreaming = async () => { c.want.stream = true; return 2; }; });
  await page.click('.monitor[data-key="horizontal"] .go-live');
  await page.waitForSelector('.modal input[aria-label="Stream title"]');
  await page.fill('.modal input[aria-label="Stream title"]', 'ONRS — Episode 42');
  const tRows = await page.$$eval('.modal .title-row', (rs) => rs.map((r) => r.textContent));
  await page.screenshot({ path: path.join(outDir, '1g-stream-title.png') });
  await page.click('.modal .btn-primary');
  await page.waitForTimeout(400);
  const tRes = await page.evaluate(() => ({ calls: window.__titleCalls || [], opened: window.__opened || [], saved: window.__app.settings.streamTitle, live: window.__app.isLive('horizontal') }));
  check('Go live asks for a title and sets it on connected YouTube', tRes.calls.length === 1 && tRes.calls[0].title === 'ONRS — Episode 42' && tRes.calls[0].platforms.join() === 'youtube' && tRes.live, JSON.stringify(tRes.calls));
  check('Facebook gets the title copied and Live Producer opened', tRes.opened.some((u) => /facebook\.com\/live\/producer/.test(u)), tRows.join(' | '));
  await page.evaluate(async () => { const app = window.__app; app.captures.horizontal.want.stream = false; app.captures.horizontal.startStreaming = window.__realStart; app.renderMonitors(); app.renderControls(); });
  // Cues and the iPad use the saved title without asking.
  await page.evaluate(() => { window.__titleCalls = []; });

  // ---- switching like OBS: transitions, studio mode (preview/program), hotkeys, stinger ----
  const sw = () => page.evaluate(() => {
    const a = window.__app; const c = a.collection;
    const name = (id) => (c.scenes.find((x) => x.id === id) || {}).name;
    return { pgm: name(c.currentSceneId), pvw: name(c.previewSceneId), studio: !!a.studioMode, trans: a.compositor.trans ? a.compositor.trans.type : null,
      editing: a.editScene().name, sourcesShown: document.querySelectorAll('#sourceList .row-item').length, editScenesItems: a.editScene().items.length };
  });
  const sceneRow = (name) => page.locator('#sceneList .row-item', { hasText: name });
  const homeScene = (await sw()).pgm;
  await page.selectOption('#transType', 'slide');
  await page.waitForTimeout(200);
  await page.evaluate(() => window.api.saveSettings({ transition: { type: 'slide', duration: 800 } }).then((st) => { window.__app.settings = st; }));
  await sceneRow('Starting Soon').click();
  const mid = await sw();
  await page.waitForTimeout(150);
  await page.screenshot({ path: path.join(outDir, '2c-slide-transition.png') });
  await page.waitForTimeout(900);
  const afterSlide = await sw();
  check('clicking a scene switches program with the chosen transition (slide)', mid.trans === 'slide' && mid.pgm === 'Starting Soon' && afterSlide.trans === null, `${JSON.stringify(mid)} → ${afterSlide.trans}`);

  await page.click('#btnStudio');
  await page.waitForTimeout(400);
  await sceneRow('Gameplay').click();
  await page.waitForTimeout(300);
  const pv = await sw();
  check('studio mode: a scene click goes to preview, program stays', pv.studio && pv.pvw === 'Gameplay' && pv.pgm === 'Starting Soon' && pv.editing === 'Gameplay' && pv.sourcesShown === pv.editScenesItems, JSON.stringify(pv));
  const shot = await page.evaluate(() => {
    const px = (c) => { const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let h = 0; for (let i = 0; i < d.length; i += 4 * 1009) h = (h * 31 + d[i] + d[i + 1] * 3 + d[i + 2] * 7) | 0; return h; };
    const comp = window.__app.compositor;
    return { preview: px(comp.previewCanvases.horizontal), program: px(comp.canvases.horizontal) };
  });
  check('preview and program show different scenes', shot.preview !== shot.program, JSON.stringify(shot));
  await page.screenshot({ path: path.join(outDir, '2d-studio-mode.png') });
  await page.evaluate(() => window.api.saveSettings({ transition: { type: 'fade', duration: 300 } }).then((st) => { window.__app.settings = st; window.__app.renderSwitcher(); }));
  await page.click('#btnTransition');
  await page.waitForTimeout(500);
  const t1 = await sw();
  check('Transition sends preview to program and swaps the old program into preview', t1.pgm === 'Gameplay' && t1.pvw === 'Starting Soon', JSON.stringify(t1));
  await page.keyboard.press('Shift+Enter');
  await page.waitForTimeout(100);
  const t2 = await sw();
  check('Shift+Enter cuts back', t2.pgm === 'Starting Soon' && t2.pvw === 'Gameplay' && t2.trans === null, JSON.stringify(t2));
  await page.evaluate(() => { const c = window.__app.collection; c.scenes.find((x) => x.name === 'Just Chatting').hotkey = 'F2'; window.__app.renderAll(); });
  await page.keyboard.press('F2');
  await page.waitForTimeout(100);
  const t3 = await sw();
  check('a scene hotkey puts that scene in preview', t3.pvw === 'Just Chatting' && t3.pgm === 'Starting Soon', JSON.stringify(t3));
  // Stinger: a video over the switch, scenes change at its transition point.
  await page.evaluate((file) => window.api.saveSettings({ transition: { type: 'stinger', stinger: { file, point: 400 } } }).then((st) => { window.__app.settings = st; window.__app.loadStinger(file); window.__app.renderSwitcher(); }), `${otherBase}/cors?p=${encodeURIComponent(path.join(FIX, 'clip.webm'))}`);
  await page.waitForTimeout(800);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(150);
  const s1 = await sw();
  const stDur = await page.evaluate(() => window.__app._stinger.el.duration);
  await page.waitForFunction(() => !window.__app.compositor.trans, null, { timeout: (stDur + 3) * 1000 }).catch(() => {});
  const s2 = await sw();
  check('stinger transition plays its video, then the new scene is on program', s1.trans === 'stinger' && s2.trans === null && s2.pgm === 'Just Chatting', `${JSON.stringify(s1)} → ${JSON.stringify(s2)} (stinger ${stDur}s)`);
  // Back to normal mode on the scene the rest of the run expects.
  await page.evaluate(() => window.api.saveSettings({ transition: { type: 'fade', duration: 300 } }).then((st) => { window.__app.settings = st; }));
  await page.click('#btnStudio');
  await page.waitForTimeout(200);
  await sceneRow(homeScene).click();
  await page.waitForTimeout(500);
  check('studio mode off: one screen per canvas again', await page.evaluate(() => !window.__app.studioMode && !window.__app.compositor.previewCanvases && !document.body.classList.contains('studio-mode')));

  // ---- iPad remote: scenes page switches the studio ----
  const rinfo = remote.configure({ enabled: true, port: 53000 + Math.floor(Math.random() * 900), osc: false });
  showFrame = frame;
  const pushState = async () => { try { remote.setState(await frame.evaluate(() => ({ structure: window.__cueline.remote.structure(), live: window.__cueline.remote.live() }))); } catch (e) { /* page busy */ } };
  const stateTimer = setInterval(pushState, 150);
  await pushState();
  await page.evaluate(() => window.__app.setRemoteClients(1));
  const ipadCtx = await browser.newContext({ viewport: { width: 1180, height: 820 }, deviceScaleFactor: 1, hasTouch: true });
  const ipad = await ipadCtx.newPage();
  ipad.on('pageerror', (e) => console.log('[ipad pageerror]', e.message));
  await ipad.goto(`http://127.0.0.1:${rinfo.port}/`);
  await ipad.waitForSelector('#conn.on', { timeout: 8000 }).catch(() => {});
  await ipad.click('#tabs [data-view="scenes"]');
  await ipad.waitForTimeout(800);
  const tiles = await ipad.$$eval('.sc-tile .sc-name', (n) => n.map((x) => x.textContent));
  check('iPad remote lists the studio scenes', tiles.length === 3 && tiles.includes('Gameplay'), tiles.join(', '));
  const pgmName = () => page.evaluate(() => window.__app.currentScene().name);
  await ipad.locator('.sc-tile', { hasText: 'Starting Soon' }).dispatchEvent('pointerdown');
  await page.waitForTimeout(700);
  check('tapping a scene on the iPad puts it on program', (await pgmName()) === 'Starting Soon', await pgmName());
  await ipad.locator('#sc-studio').dispatchEvent('pointerdown');
  await page.waitForTimeout(600);
  await ipad.locator('.sc-tile', { hasText: 'Gameplay' }).dispatchEvent('pointerdown');
  await page.waitForTimeout(700);
  const st1 = await page.evaluate(() => ({ studio: window.__app.studioMode, pvw: window.__app.editScene().name, pgm: window.__app.currentScene().name }));
  check('iPad: studio mode on, a tap puts the scene in preview', st1.studio && st1.pvw === 'Gameplay' && st1.pgm === 'Starting Soon', JSON.stringify(st1));
  await ipad.waitForTimeout(900);
  const imgs = await ipad.evaluate(() => [...document.querySelectorAll('.sc-img img')].map((i) => i.naturalWidth));
  await ipad.screenshot({ path: path.join(outDir, '9b-ipad-scenes.png') });
  check('iPad shows live program and preview pictures', imgs.every((w) => w >= 400), JSON.stringify(imgs));
  await ipad.locator('#sc-take').dispatchEvent('pointerdown');
  await page.waitForTimeout(800);
  const st2 = await page.evaluate(() => ({ pvw: window.__app.editScene().name, pgm: window.__app.currentScene().name }));
  check('iPad Transition sends preview to program', st2.pgm === 'Gameplay' && st2.pvw === 'Starting Soon', JSON.stringify(st2));
  const http2 = await (await fetch(`http://127.0.0.1:${rinfo.port}/api/scene/3`)).json();
  await page.waitForTimeout(500);
  check('Stream Deck / Companion command scene/3 picks the third scene', http2.ok && (await page.evaluate(() => window.__app.editScene().name)) === 'Just Chatting');
  await ipad.locator('#sc-studio').dispatchEvent('pointerdown');
  await page.waitForTimeout(500);
  // iPhone (Pro Max size), added to the Home Screen.
  const iphCtx = await browser.newContext({ viewport: { width: 440, height: 956 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
  const iph = await iphCtx.newPage();
  const iphErr = [];
  iph.on('pageerror', (e) => iphErr.push(e.message));
  await iph.goto(`http://127.0.0.1:${rinfo.port}/`);
  await iph.waitForSelector('#conn.on', { timeout: 8000 }).catch(() => {});
  for (const v of ['deck', 'scenes', 'list', 'pads', 'playlist']) {
    const tab = iph.locator(`#tabs [data-view="${v}"]`);
    if (await tab.count()) { await tab.tap(); await iph.waitForTimeout(500); await iph.screenshot({ path: path.join(outDir, `9e-phone-${v}.png`) }); }
  }
  check('iPhone remote loads without errors', !iphErr.length, iphErr.join(' | '));
  globalThis.__phoneCheck && await globalThis.__phoneCheck(iph, check);
  await iphCtx.close();

  // An old iPad (iOS 12): no pointer events, replaceChildren, fromEntries, flatMap or ResizeObserver.
  const oldCtx = await browser.newContext({ viewport: { width: 1024, height: 768 }, deviceScaleFactor: 1, hasTouch: true, isMobile: true });
  await oldCtx.addInitScript(() => {
    delete window.PointerEvent; delete window.ResizeObserver;
    delete Element.prototype.replaceChildren; delete DocumentFragment.prototype.replaceChildren;
    delete Object.fromEntries; delete Array.prototype.flatMap;
    delete Element.prototype.setPointerCapture;
    window.__oldErrors = [];
    window.addEventListener('error', (e) => window.__oldErrors.push(e.message));
  });
  const old = await oldCtx.newPage();
  const oldErr = [];
  old.on('pageerror', (e) => oldErr.push(e.message));
  await old.goto(`http://127.0.0.1:${rinfo.port}/`);
  const oldConn = await old.waitForSelector('#conn.on', { timeout: 8000 }).then(() => true).catch(() => false);
  const ovHidden = await old.evaluate(() => getComputedStyle(document.getElementById('overlay')).display === 'none' || document.getElementById('overlay').hidden);
  check('older iPads (no pointer events etc.) connect to the remote', oldConn && ovHidden && !oldErr.length, oldErr.join(' | '));
  await old.tap('#tabs [data-view="scenes"]');
  await old.waitForTimeout(600);
  await old.locator('.sc-tile', { hasText: 'Just Chatting' }).tap();
  await page.waitForTimeout(800);
  const oldPicked = await page.evaluate(() => ({ pvw: window.__app.editScene().name, pgm: window.__app.currentScene().name }));
  check('older iPads: tapping a scene works', oldPicked.pvw === 'Just Chatting' || oldPicked.pgm === 'Just Chatting', JSON.stringify(oldPicked));
  await old.screenshot({ path: path.join(outDir, '9d-old-ipad.png') });
  await oldCtx.close();

  // Deck: our own Stream-Deck-style grid, laid out on the iPad and saved on the computer.
  await ipad.click('#tabs [data-view="deck"]');
  await ipad.waitForTimeout(500);
  const deckKeys = await ipad.$$eval('#dk-grid .dk-key:not(.empty) .dk-label', (n) => n.map((x) => x.textContent));
  check('deck starts with a button per scene', deckKeys.join('|') === 'Starting Soon|Gameplay|Just Chatting', deckKeys.join('|'));
  const press = async (i) => { const k = ipad.locator('#dk-grid .dk-key').nth(i); await k.dispatchEvent('pointerdown', { button: 0, pointerId: 1 }); await ipad.waitForTimeout(60); await k.dispatchEvent('pointerup', { button: 0, pointerId: 1 }); };
  await press(1);
  await page.waitForTimeout(700);
  await ipad.waitForTimeout(300);
  const deckLit = await ipad.$$eval('#dk-grid .dk-key', (n) => n.map((x) => x.className));
  check('a deck button switches the scene and lights up red for program', (await pgmName()) === 'Gameplay' && /pgm/.test(deckLit[1]), `${await pgmName()} ${deckLit[1]}`);
  // Edit: make the 4th button a Transition, red, with the cut icon and a label.
  await ipad.click('#dk-edit');
  await press(3);
  await ipad.waitForSelector('#dk-sheet:not([hidden])');
  await ipad.selectOption('#f-type', 'transition');
  await ipad.fill('#f-label', 'TAKE');
  await ipad.click('#f-colors button:nth-child(5)');
  await ipad.screenshot({ path: path.join(outDir, '9c-ipad-deck-edit.png') });
  await ipad.click('#dk-form button[type=submit]');
  await ipad.click('#dk-done');
  await ipad.waitForTimeout(400);
  const saved = await (await fetch(`http://127.0.0.1:${rinfo.port}/api/deck`)).json();
  check('deck edits are saved on the computer', saved.deck && saved.deck.pages[0].buttons[3] && saved.deck.pages[0].buttons[3].type === 'transition' && saved.deck.pages[0].buttons[3].label === 'TAKE', JSON.stringify(saved.deck && saved.deck.pages[0].buttons[3]));
  // Go live needs a press-and-hold: a quick tap only shows a hint.
  const liveIdx = saved.deck.pages[1].buttons.findIndex((b) => b && b.type === 'live');
  await ipad.click('#dk-pages button:nth-child(2)');
  await ipad.waitForTimeout(200);
  await press(liveIdx);
  await ipad.waitForTimeout(300);
  const hint = await ipad.textContent('#dk-hint');
  check('Go live on the deck needs a hold (a quick tap only shows a hint)', /Hold/.test(hint) && !(await page.evaluate(() => window.__app.isLive('horizontal'))), hint);
  await ipad.click('#dk-pages button:nth-child(1)');
  await ipad.waitForTimeout(300);
  await ipad.screenshot({ path: path.join(outDir, '9d-ipad-deck.png') });
  clearInterval(stateTimer);
  await page.evaluate(() => window.__app.setRemoteClients(0));
  remote.stop();
  await ipadCtx.close();
  await sceneRow(homeScene).click();
  await page.waitForTimeout(400);

  // GO 4: broadcast cue goes live on every canvas; the stream must carry the cue's tone.
  // Mute everything except the show so the level measured in the stream can only be the cue.
  await page.evaluate(() => {
    for (const src of Object.values(window.__app.collection.sources)) if (src.type !== 'show_audio') src.muted = true;
    window.__app.commit();
  });
  await page.keyboard.press('Space');
  await page.waitForTimeout(8000);
  const live = await page.evaluate(() => ['horizontal', 'vertical'].map((k) => window.__app.isLive(k)));
  check('broadcast cue goes live on both canvases', live[0] && live[1]);
  await page.screenshot({ path: path.join(outDir, '3-live-from-a-cue.png') });

  // ---- phone camera: real HTTPS server, a second page as the phone ----
  await page.evaluate(() => window.__app.applySettings({ phones: { enabled: true, port: 0 } }));
  await page.evaluate(() => window.api.phones.start({ port: 0 }));
  const info = await page.evaluate(() => window.api.phones.info());
  const local = `https://127.0.0.1:${info.port}/?k=${info.key}`;
  check('phone server is running with a join key', info.running && info.key && info.key.length >= 10, `port ${info.port}`);
  const phoneCtx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, permissions: ['camera', 'microphone'] });
  const phone = await phoneCtx.newPage();
  phone.on('pageerror', (e) => errors.push('phone: ' + e.message));
  await phone.goto(local);
  await phone.fill('#name', 'Stage left iPhone');
  await phone.dispatchEvent('#name', 'change');
  await phone.click('#go');
  await page.waitForFunction(() => window.__app.phones.list().some((p) => p.streaming), null, { timeout: 20000 }).catch(() => {});
  const plist = await page.evaluate(() => window.__app.phones.list());
  check('phone connects over WebRTC and is listed', plist.some((p) => p.streaming && p.name === 'Stage left iPhone'), JSON.stringify(plist.map((p) => [p.name, p.streaming])));
  await page.evaluate(() => { const p = window.__app.phones.list().find((x) => x.streaming); window.__app.addPhoneSource(p); });
  await page.waitForTimeout(3000);
  const phoneSrc = await page.evaluate(() => {
    const s = Object.values(window.__app.collection.sources).find((x) => x.type === 'phone');
    const r = window.__app.runtimes.get(s.id);
    return { ready: r.ready, w: r.nativeW, h: r.nativeH, status: r.status };
  });
  check('phone camera source shows video', phoneSrc.ready && phoneSrc.w > 0, JSON.stringify(phoneSrc));
  await phone.waitForFunction(() => document.body.classList.contains('live'), null, { timeout: 5000 }).catch(() => {});
  const tally = await phone.textContent('#badge');
  check('phone shows the on-air tally', /ON AIR/.test(tally), tally);
  await phone.screenshot({ path: path.join(outDir, '7-phone-on-air.png') });
  await page.waitForTimeout(1500);
  await page.screenshot({ path: path.join(outDir, '4-phone-in-scene.png') });

  // phones dialog with QR
  await page.click('#btnPhones');
  await page.waitForTimeout(500);
  check('phones dialog shows a QR code', await page.evaluate(() => !!document.querySelector('.qr-box svg path')));
  await page.screenshot({ path: path.join(outDir, '5-phones-dialog.png') });
  await page.keyboard.press('Escape');

  // import dialog lists OBS and Streamlabs collections
  await page.click('#btnImport');
  await page.waitForTimeout(300);
  const imp = await page.textContent('.modal');
  check('import dialog offers OBS and Streamlabs scenes', /OBS Studio scene collections/.test(imp) && /Streamlabs Gaming/.test(imp) && /\.overlay/.test(imp));
  await page.click('label[for="imp-streamlabs-0"]');
  const obsFieldsHidden = await page.evaluate(() => [...document.querySelectorAll('.modal .field-label')].filter((l) => /OBS base canvas/.test(l.textContent) && l.offsetParent).length === 0);
  check('OBS canvas fields hide for Streamlabs files', obsFieldsHidden);
  await page.screenshot({ path: path.join(outDir, '9-import-dialog.png') });
  await page.keyboard.press('Escape');

    // program output to the default device
  const outs = await page.evaluate(async () => (await window.__app.audio.setProgramOutputs([{ deviceId: 'default', label: 'Default', channel: 0 }])).map((o) => ({ ok: o.ok, error: o.error, channels: o.channels })));
  check('program mix opens on an extra output', outs.length === 1 && outs[0].ok, JSON.stringify(outs));
  await page.click('#btnSettings');
  await page.click('.tabs button[data-tab="audio"]');
  await page.click('text=Add output');
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(outDir, '6-audio-outputs.png') });
  await page.keyboard.press('Escape');

  // Show tab with a broadcast cue in the inspector
  await page.click('.view-tab[data-tab="show"]');
  await frame.evaluate(() => {
    const { S } = window.__cueline;
    const c = S.show.cueLists[0].cues[0];
    S.sel = new Set([c.id]); S.focusId = c.id; S.tab = 'type';
    window.dispatchEvent(new Event('focus'));
  });
  await frame.evaluate(() => document.querySelector('#cue-list .cue-row, #cue-list [data-id]')?.click());
  await page.waitForTimeout(300);
  await frame.evaluate(() => { const t = [...document.querySelectorAll('#inspector-tabs .itab')].find((b) => b.textContent === 'Broadcast'); if (t) t.click(); });
  await page.waitForTimeout(300);
  const insp = await frame.evaluate(() => document.querySelector('#inspector-body') && document.querySelector('#inspector-body').textContent);
  check('broadcast cue inspector lists studio scenes', /Action/.test(insp || '') && /Scene/.test(insp || ''), (insp || '').slice(0, 80));
  await page.screenshot({ path: path.join(outDir, '8-show-tab.png') });
  await page.click('.view-tab[data-tab="studio"]');

  // stop everything
  await page.evaluate(async () => { for (const k of ['horizontal', 'vertical']) if (window.__app.isLive(k)) await window.__app.stopLive(k); });
  await page.waitForTimeout(3000);
  await phoneCtx.close();
  await browser.close();
  phones.stop();
  server.close(); other.close();

  // The stream outputs: right size, H.264 + AAC, and the cue's 440 Hz tone is audible in them.
  const probe = (f) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,width,height:format=duration', '-of', 'json', f]).toString());
  for (const [f, w, hgt] of [['youtube.flv', 1280, 720], ['facebook.flv', 1280, 720], ['tiktok.flv', 720, 1280], ['instagram.flv', 720, 1280]]) {
    const file = path.join(outDir, f);
    if (!fs.existsSync(file)) { check(`stream ${f}`, false, 'missing'); continue; }
    const p = probe(file);
    const v = p.streams.find((s) => s.codec_name === 'h264');
    const a = p.streams.find((s) => s.codec_name === 'aac');
    let vol = -91;
    try {
      const outp = execFileSync('ffmpeg', ['-v', 'info', '-i', file, '-af', 'volumedetect', '-vn', '-f', 'null', '-'], { stdio: ['ignore', 'pipe', 'pipe'] }).toString();
      void outp;
    } catch (e) { /* volumedetect logs on stderr */ }
    try {
      const r = require('child_process').spawnSync('ffmpeg', ['-i', file, '-af', 'volumedetect', '-vn', '-f', 'null', '-'], { encoding: 'utf8' });
      const m = /max_volume: (-?[\d.]+) dB/.exec(r.stderr);
      if (m) vol = parseFloat(m[1]);
    } catch (e) { /* ignore */ }
    check(`stream ${f}`, !!(v && a && v.width === w && v.height === hgt && vol > -30), `${v ? `${v.width}x${v.height}` : 'no video'} ${a ? 'aac' : 'no audio'} ${parseFloat(p.format.duration).toFixed(1)}s, max ${vol} dB`);
  }
  const realErrors = errors.filter((e) => !/favicon|ERR_NAME_NOT_RESOLVED|irc-ws|sb:\/\/media/.test(e));
  check('no page errors', !realErrors.length, realErrors.slice(0, 5).join(' | '));
  console.log(ok ? `PASS cue-stream (screenshots in ${outDir})` : `FAIL cue-stream (screenshots in ${outDir})`);
  process.exit(ok ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
