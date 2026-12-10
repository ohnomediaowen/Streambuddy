'use strict';
const { app, BrowserWindow, ipcMain, dialog, desktopCapturer, protocol, session, shell, Menu, safeStorage, systemPreferences, nativeImage, net } = require('electron');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');

const { OutputManager, joinStreamUrl, timestampName } = require('./outputs');
const { StemManager } = require('./stems');
const { Store, PLATFORM_PRESETS, defaultCollection } = require('./store');
const { findFfmpeg, probeEncoders } = require('./ffmpeg');
const { importObsCollection, findObsCollections } = require('./obsImport');
const { importStreamlabsCollection, importStreamlabsOverlay, isStreamlabsCollection, findStreamlabsCollections } = require('./slobsImport');
const { extractZip } = require('./show/zip.cjs');
const { BrowserSources } = require('./browserSources');
const show = require('./show/index.cjs');
const { PhoneCams } = require('./phones');
const { Titles } = require('./titles');

const SRC_ROOT = path.join(__dirname, '..'); // .../src
const isMac = process.platform === 'darwin';

protocol.registerSchemesAsPrivileged([
  { scheme: 'sb', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
  // corsEnabled: belt and braces for anything that loads media:// with crossOrigin='anonymous'. The
  // show's streamed audio and video pads use sb://media (see corsMediaUrl in src/show/video.js).
  { scheme: 'media', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
]);

// Cues must be able to start sound without a click first, and keep exact timing in the background.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
// Phone cameras connect over the local network; real addresses (not mDNS names) make that reliable.
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');

// One copy at a time; double-clicking a show file while running opens it in the running copy.
const multiple = process.argv.includes('--allow-multiple');
const profileArg = process.argv.find((x) => x.startsWith('--profile-dir='));
if (profileArg) app.setPath('userData', profileArg.slice('--profile-dir='.length));
if (!multiple && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
    const p = show.showPathFromArgv(argv);
    if (p) { show.openPath(p); sendToUI('menu', 'show-tab'); }
  });
}
let pendingShow = show.showPathFromArgv(process.argv);
app.on('open-file', (event, filePath) => {
  event.preventDefault();
  if (win) { show.openPath(filePath); sendToUI('menu', 'show-tab'); } else pendingShow = filePath;
});

let win = null;
let titles = null;
let store = null;
let outputs = null;
let stems = null;
let browsers = null;
let phones = null;
let showReady = false;
let encodersPromise = null;
let pendingDisplay = null; // capture target for the getDisplayMedia fallback
const ffmpegPath = findFfmpeg();
const logLines = [];

function log(line) {
  const s = `${new Date().toISOString()} ${line}`;
  logLines.push(s);
  if (logLines.length > 2000) logLines.shift();
  if (!app.isPackaged) console.log(s);
}

const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml', '.tga': 'image/x-tga', '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
  '.mkv': 'video/x-matroska', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.flac': 'audio/flac', '.aac': 'audio/aac', '.m4a': 'audio/mp4',
  '.wave': 'audio/wav', '.oga': 'audio/ogg', '.opus': 'audio/ogg', '.ogv': 'video/ogg',
};

// Serve a file with HTTP Range support (needed for video seeking/looping).
function serveFile(file, request) {
  let stat;
  try { stat = fs.statSync(file); } catch (e) { return new Response('Not found', { status: 404 }); }
  if (!stat.isFile()) return new Response('Not found', { status: 404 });
  const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
  const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-cache' };
  const range = request.headers.get('range');
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    let start = m && m[1] ? parseInt(m[1], 10) : 0;
    let end = m && m[2] ? parseInt(m[2], 10) : stat.size - 1;
    if (m && !m[1] && m[2]) { start = Math.max(0, stat.size - parseInt(m[2], 10)); end = stat.size - 1; }
    end = Math.min(end, stat.size - 1);
    if (start > end || start >= stat.size) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${stat.size}` } });
    headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
    headers['Content-Length'] = String(end - start + 1);
    return new Response(Readable.toWeb(fs.createReadStream(file, { start, end })), { status: 206, headers });
  }
  headers['Content-Length'] = String(stat.size);
  return new Response(Readable.toWeb(fs.createReadStream(file)), { status: 200, headers });
}

function registerProtocol() {
  protocol.handle('sb', (request) => {
    const url = new URL(request.url);
    if (url.host === 'app') {
      const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
      const file = path.normalize(path.join(SRC_ROOT, rel));
      if (!file.startsWith(SRC_ROOT)) return new Response('Forbidden', { status: 403 });
      return serveFile(file, request);
    }
    if (url.host === 'media') {
      const p = url.searchParams.get('p');
      if (!p) return new Response('Bad request', { status: 400 });
      return serveFile(p, request);
    }
    return new Response('Not found', { status: 404 });
  });
}

function sendToUI(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function anyLive() {
  const st = outputs.status();
  return Object.values(st).some((c) => c.encoding);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1480, height: 940, minWidth: 1100, minHeight: 700,
    backgroundColor: '#0e1016', title: 'Cue Stream', show: false,
    icon: path.join(SRC_ROOT, 'renderer', 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false,
      webviewTag: true, // embedded platform chats
    },
  });
  win.once('ready-to-show', () => win.show());
  showReady = false;
  show.attachWindow(win);
  if (pendingShow) { show.openPath(pendingShow); pendingShow = null; }
  win.loadURL('sb://app/renderer/index.html');
  win.webContents.setWindowOpenHandler(({ url, frameName }) => {
    // The pop-out program monitor: a blank window the studio draws the program canvas into.
    if (frameName === 'cs-program' && url === 'about:blank') {
      return { action: 'allow', overrideBrowserWindowOptions: { width: 960, height: 574, minWidth: 320, minHeight: 200, title: 'Cue Stream — Program', backgroundColor: '#000000', autoHideMenuBar: true, show: true } };
    }
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('did-create-window', (child, { frameName }) => {
    if (frameName !== 'cs-program') return;
    child.setMenuBarVisibility(false);
    child.webContents.on('will-navigate', (e) => e.preventDefault());
    const closeChild = () => { if (!child.isDestroyed()) child.destroy(); };
    win.once('closed', closeChild);
    child.on('closed', () => { if (!win.isDestroyed()) win.removeListener('closed', closeChild); });
  });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('sb://app/')) e.preventDefault(); });
  win.on('close', (e) => {
    if (win.__forceClose) return;
    e.preventDefault();
    if (win.__closing) return;
    if (anyLive()) {
      const choice = dialog.showMessageBoxSync(win, {
        type: 'warning', buttons: ['Stop and quit', 'Cancel'], defaultId: 1, cancelId: 1,
        message: 'You are live or recording.', detail: 'Quitting will end your streams and finish any recordings.',
      });
      if (choice !== 0) return;
    }
    win.__closing = true;
    // The show asks about unsaved changes first; it answers with app:close-now or app:close-cancelled.
    if (!(showReady && show.requestClose())) finishClose();
  });
  win.on('closed', () => { win = null; browsers.destroyAll(); if (phones) phones.detachAll(); });
}

// First launch: bring scenes, destinations and settings over from Stream Buddy if it was installed.
function migrateFromStreamBuddy() {
  try {
    const dir = app.getPath('userData');
    if (fs.existsSync(path.join(dir, 'settings.json')) || fs.existsSync(path.join(dir, 'collection.json'))) return;
    const old = path.join(path.dirname(dir), 'Stream Buddy');
    if (!fs.existsSync(path.join(old, 'settings.json'))) return;
    fs.mkdirSync(dir, { recursive: true });
    for (const f of ['settings.json', 'collection.json']) if (fs.existsSync(path.join(old, f))) fs.copyFileSync(path.join(old, f), path.join(dir, f));
    log('copied settings and scenes from Stream Buddy');
  } catch (e) { log('Stream Buddy migration skipped: ' + e.message); }
}

function finishClose() {
  if (!win || win.isDestroyed()) return;
  win.__forceClose = true;
  outputs.shutdown().finally(() => { if (win && !win.isDestroyed()) win.close(); });
}

// Embedded chat pages: always sandboxed, always our scraper preload, https only.
const CHAT_PRELOAD = path.join(SRC_ROOT, 'chat-preload.js');
app.on('web-contents-created', (_e, contents) => {
  contents.on('will-attach-webview', (ev, webPreferences, params) => {
    delete webPreferences.preloadURL;
    webPreferences.preload = CHAT_PRELOAD;
    webPreferences.nodeIntegration = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    if (!/^https:\/\//.test(params.src || '')) ev.preventDefault();
  });
  if (contents.getType() === 'webview') {
    // sign-in popups (Discord, Twitch, YouTube) open in a small window that shares the chat session
    contents.setWindowOpenHandler(({ url }) => {
      if (!/^https:\/\//.test(url)) return { action: 'deny' };
      return { action: 'allow', overrideBrowserWindowOptions: { width: 520, height: 720, autoHideMenuBar: true, webPreferences: { partition: 'persist:chat', sandbox: true, contextIsolation: true } } };
    });
  }
});

async function resolveYouTubeLive(input) {
  const s = String(input || '').trim();
  let m = /(?:v=|youtu\.be\/|\/live\/|\/shorts\/)([\w-]{11})/.exec(s);
  if (m) return { videoId: m[1] };
  if (/^[\w-]{11}$/.test(s) && !s.startsWith('@')) return { videoId: s };
  let channelPath;
  if (/youtube\.com\/(@[\w.-]+|channel\/[\w-]+|c\/[\w.-]+)/.test(s)) channelPath = /youtube\.com\/(@[\w.-]+|channel\/[\w-]+|c\/[\w.-]+)/.exec(s)[1];
  else channelPath = s.startsWith('@') ? s : '@' + s;
  const res = await net.fetch(`https://www.youtube.com/${channelPath}/live`, { headers: { 'Accept-Language': 'en-US,en;q=0.9', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36' } });
  const html = await res.text();
  m = /<link rel="canonical" href="https:\/\/www\.youtube\.com\/watch\?v=([\w-]{11})"/.exec(html);
  if (m && /"isLive(?:Now|Content)":true/.test(html)) return { videoId: m[1] };
  if (m) return { videoId: m[1], upcoming: true };
  return { error: `${channelPath} isn’t live right now. Start your stream, then click Try again.` };
}

function buildMenu() {
  const send = (cmd) => () => sendToUI('menu', cmd);
  const sections = show.menuSections();
  const pick = (label) => sections.find((x) => x.label === label || x.role === label.toLowerCase());
  const showFile = pick('File').submenu.filter((x) => !(x.role === 'quit') && x.label !== 'Settings…');
  while (showFile.length && showFile[showFile.length - 1].type === 'separator') showFile.pop();
  const showView = pick('View').submenu.filter((x) => !x.role);
  const template = [
    ...(isMac ? [{
      label: app.name,
      submenu: [
        { role: 'about' }, { type: 'separator' },
        { label: 'Settings…', accelerator: 'CmdOrCtrl+,', click: send('settings') },
        { label: 'Show Settings…', accelerator: 'CmdOrCtrl+Shift+,', click: send('show-settings') },
        { type: 'separator' }, { role: 'services' }, { type: 'separator' },
        { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' },
      ],
    }] : []),
    {
      label: 'File',
      submenu: [
        ...showFile,
        { type: 'separator' },
        { label: 'Import OBS or Streamlabs Scenes…', click: send('import-obs') },
        { label: 'Export Scene Collection…', click: send('export') },
        { label: 'New Scene Collection', click: send('new-collection') },
        { type: 'separator' },
        { label: 'Open Recordings Folder', click: () => shell.openPath(store.settings.recording.dir) },
        ...(isMac ? [{ type: 'separator' }, { role: 'close' }] : [
          { label: 'Settings…', accelerator: 'CmdOrCtrl+,', click: send('settings') },
          { label: 'Show Settings…', accelerator: 'CmdOrCtrl+Shift+,', click: send('show-settings') },
          { type: 'separator' }, { role: 'quit', label: 'Exit' },
        ]),
      ],
    },
    pick('Edit'),
    pick('Cue'),
    pick('Playback'),
    {
      label: 'Broadcast',
      submenu: [
        { label: 'Go Live Everywhere / End Stream', accelerator: 'CmdOrCtrl+Shift+L', click: send('live-all') },
        { label: 'Start / Stop Recording', accelerator: 'CmdOrCtrl+Shift+R', click: send('record-all') },
        { type: 'separator' },
        { label: 'Connect a Phone Camera…', accelerator: 'CmdOrCtrl+Shift+C', click: send('phones') },
        { label: 'Stream Destinations…', click: send('settings:destinations') },
        { label: 'Audio Outputs…', click: send('settings:audio') },
      ],
    },
    pick('Video'),
    {
      label: 'View',
      submenu: [
        { label: 'Studio', accelerator: 'CmdOrCtrl+Alt+1', click: send('studio-tab') },
        { label: 'Show', accelerator: 'CmdOrCtrl+Alt+2', click: send('show-tab') },
        { type: 'separator' },
        ...showView,
        { type: 'separator' },
        { label: 'Pop Out Program (Horizontal)', accelerator: 'CmdOrCtrl+Shift+P', click: send('popout-program') },
        { label: 'Countdown Timer…', accelerator: 'CmdOrCtrl+Alt+T', click: send('timer') },
        { type: 'separator' },
        { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' },
        { role: 'togglefullscreen' },
        ...(app.isPackaged ? [] : [{ role: 'reload' }, { role: 'toggleDevTools' }]),
      ],
    },
    { role: 'windowMenu' },
    {
      role: 'help',
      submenu: [
        ...pick('Help').submenu,
        { label: 'CueCam (phone and webcam cameras)…', click: () => shell.openExternal(`http://127.0.0.1:${cuecam ? cuecam.httpPort : 5757}/`) },
        { label: 'Cue Stream on GitHub', click: () => shell.openExternal('https://github.com/ohnomediaowen/Streambuddy') },
        { label: 'Show Log File', click: () => { const f = writeLog(); if (f) shell.showItemInFolder(f); } },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function writeLog() {
  try {
    const f = path.join(app.getPath('userData'), 'cuestream.log');
    fs.writeFileSync(f, logLines.join('\n'));
    return f;
  } catch (e) { return null; }
}

function resolveEncoderCfg(canvasKey, encoders) {
  const s = store.settings;
  const c = s.canvases[canvasKey];
  let encoder = s.encoder;
  const ids = encoders.map((e) => e.id);
  if (encoder === 'auto' || !ids.includes(encoder)) encoder = ids[0] || 'libx264';
  return {
    width: c.width, height: c.height,
    outWidth: c.outWidth || c.width, outHeight: c.outHeight || c.height,
    fps: c.fps, videoBitrate: c.videoBitrate, audioBitrate: s.audioBitrate, encoder, preset: s.preset,
  };
}

function registerIpc() {
  ipcMain.handle('state:load', async () => {
    const enc = await encodersPromise;
    return {
      settings: store.publicSettings(),
      collection: store.collection,
      presets: PLATFORM_PRESETS,
      platform: process.platform,
      version: app.getVersion(),
      encoders: enc.encoders,
      ffmpegOk: enc.ok,
      ffmpegError: enc.ok ? null : enc.error,
      screenAccess: isMac ? systemPreferences.getMediaAccessStatus('screen') : 'granted',
    };
  });
  ipcMain.handle('settings:save', (_e, s) => store.saveSettings(s));
  ipcMain.handle('collection:save', (_e, c) => { store.saveCollection(c); return true; });
  ipcMain.handle('dest:upsert', (_e, { dest, key }) => store.upsertDestination(dest, key));
  ipcMain.handle('dest:delete', (_e, id) => store.deleteDestination(id));
  ipcMain.handle('dest:reveal', (_e, id) => store.getKey(id));

  ipcMain.handle('capture:sources', async () => {
    const list = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 320, height: 180 }, fetchWindowIcons: false });
    return list.map((s) => ({ id: s.id, name: s.name, displayId: s.display_id, kind: s.id.startsWith('screen') ? 'screen' : 'window', thumb: s.thumbnail.isEmpty() ? '' : s.thumbnail.toDataURL() }));
  });
  ipcMain.handle('capture:setTarget', (_e, t) => { pendingDisplay = t; return true; });
  ipcMain.handle('perm:media', async (_e, kind) => {
    if (!isMac) return true;
    if (kind === 'screen') return systemPreferences.getMediaAccessStatus('screen') === 'granted';
    try { return await systemPreferences.askForMediaAccess(kind); } catch (e) { return false; }
  });
  ipcMain.handle('perm:openScreenSettings', () => {
    if (isMac) shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
  });

  ipcMain.handle('dialog:openFile', async (_e, { kind }) => {
    const filters = {
      image: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg'] }],
      media: [{ name: 'Video / Audio', extensions: ['mp4', 'mov', 'm4v', 'webm', 'mkv', 'mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac'] }],
      obs: [{ name: 'OBS or Streamlabs scene collection', extensions: ['json', 'overlay'] }, { name: 'Streamlabs overlay', extensions: ['overlay'] }],
      html: [{ name: 'Web page', extensions: ['html', 'htm'] }],
    }[kind] || [];
    const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [...filters, { name: 'All files', extensions: ['*'] }] });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle('dialog:chooseDir', async (_e, current) => {
    const r = await dialog.showOpenDialog(win, { defaultPath: current, properties: ['openDirectory', 'createDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle('shell:showItem', (_e, f) => shell.showItemInFolder(f));
  ipcMain.handle('shell:openExternal', (_e, url) => { if (/^https?:\/\//.test(url)) shell.openExternal(url); });

  ipcMain.handle('obs:find', () => {
    const r = findObsCollections();
    r.collections = r.collections.map((c) => ({ ...c, source: 'obs' }));
    r.streamlabs = findStreamlabsCollections();
    return r;
  });
  // OBS scene collections (.json), Streamlabs scene collections (.json) and Streamlabs overlays (.overlay).
  ipcMain.handle('obs:import', async (_e, { file, baseWidth, baseHeight }) => {
    const V = store.settings.canvases.vertical;
    const opts = { baseWidth, baseHeight, verticalWidth: V.width, verticalHeight: V.height };
    if (/\.overlay$/i.test(file)) {
      // Unpack next to the user's settings so the overlay's images and videos stay available.
      const name = path.basename(file).replace(/\.overlay$/i, '');
      const root = path.join(app.getPath('userData'), 'Imported overlays');
      let dir = path.join(root, name.replace(/[\\/:*?"<>|]/g, '-'));
      for (let n = 2; fs.existsSync(dir); n++) dir = path.join(root, `${name.replace(/[\\/:*?"<>|]/g, '-')} ${n}`);
      await extractZip(file, dir);
      log(`unpacked overlay ${file} -> ${dir}`);
      return importStreamlabsOverlay(dir, { ...opts, name });
    }
    const json = fs.readFileSync(file, 'utf8');
    let raw;
    try { raw = JSON.parse(json); } catch (e) { throw new Error('This file is not a scene collection (it is not valid JSON).'); }
    if (isStreamlabsCollection(raw)) {
      const name = (findStreamlabsCollections().find((c) => path.resolve(c.file) === path.resolve(file)) || {}).name;
      return importStreamlabsCollection(raw, { ...opts, name });
    }
    const res = importObsCollection(raw, opts);
    res.base = { horizontal: { width: baseWidth, height: baseHeight }, vertical: null };
    res.format = 'obs';
    return res;
  });
  ipcMain.handle('collection:replace', (_e, c) => {
    const backup = store.backupCollection();
    store.saveCollection(c);
    store.flush('collection');
    return { backup };
  });
  ipcMain.handle('collection:new', () => {
    store.backupCollection();
    const c = defaultCollection();
    store.saveCollection(c);
    return c;
  });
  ipcMain.handle('collection:export', async () => {
    const r = await dialog.showSaveDialog(win, { defaultPath: `${store.collection.name || 'Cue Stream'}.streambuddy.json`, filters: [{ name: 'Cue Stream scene collection', extensions: ['json'] }] });
    if (r.canceled) return null;
    fs.writeFileSync(r.filePath, JSON.stringify(store.collection, null, 2));
    return r.filePath;
  });
  ipcMain.handle('collection:importNative', (_e, file) => {
    const c = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!c || !Array.isArray(c.scenes) || !c.sources) throw new Error('Not a Cue Stream scene collection');
    return c;
  });

  // ---- outputs ----
  ipcMain.handle('out:open', async (_e, canvasKey) => {
    const enc = await encodersPromise;
    if (!enc.ok) throw new Error('FFmpeg is not available: ' + (enc.error || 'unknown error'));
    const cfg = resolveEncoderCfg(canvasKey, enc.encoders);
    return { sessionId: outputs.openEncoder(canvasKey, cfg), cfg };
  });
  ipcMain.on('out:chunk', (_e, canvasKey, sessionId, buf) => { outputs.pushChunk(canvasKey, sessionId, buf); });
  // Separate audio files per source while recording (see stems.js).
  ipcMain.handle('stems:open', (_e, { sampleRate, startWall }) => {
    try { const r = store.settings.recording; return stems.open({ dir: r.dir, base: timestampName(), sampleRate, startWall, format: r.stemFormat || 'wav24', targetRate: r.stemRate || 48000 }); } catch (e) { log(`stems: could not start: ${e.message}`); return null; }
  });
  ipcMain.handle('stems:add', (_e, info) => { try { return stems.addStem(info); } catch (e) { log(`stems: could not add ${info && info.name}: ${e.message}`); return null; } });
  ipcMain.on('stems:chunk', (_e, id, buf) => { stems.chunk(id, new Float32Array(buf.buffer ? buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) : buf)); });
  // Cue Edit is a separate install. It registers the cue-edit:// link; a custom program path in settings wins.
  let lastSession = null;
  ipcMain.handle('cueedit:open', async (_e, folder) => {
    const dir = folder || lastSession;
    if (!dir) return { ok: false, reason: 'none' };
    lastSession = dir;
    const exe = store.settings.recording.cueEditPath;
    try {
      if (exe) { require('child_process').spawn(exe, [dir], { detached: true, stdio: 'ignore' }).unref(); return { ok: true }; }
      await shell.openExternal('cue-edit://open?session=' + encodeURIComponent(dir));
      return { ok: true };
    } catch (e) { log(`cue edit: could not open: ${e.message}`); return { ok: false, reason: 'missing' }; }
  });
  ipcMain.handle('stems:close', (_e, extra) => stems.close(extra || {}).then((f) => { if (f) lastSession = f.folder || f; return f; }));
  ipcMain.handle('out:close', (_e, canvasKey) => outputs.closeEncoder(canvasKey));
  ipcMain.handle('out:stream-start', (_e, canvasKey, onlyIds) => {
    const dests = store.settings.destinations
      .filter((d) => d.canvas === canvasKey && d.enabled !== false && (!onlyIds || onlyIds.includes(d.id)))
      .map((d) => ({ id: d.id, name: d.name || (PLATFORM_PRESETS[d.platform] || {}).label || 'Destination', url: joinStreamUrl(d.server, store.getKey(d.id)) }))
      .filter((d) => d.url);
    outputs.startStreaming(canvasKey, dests);
    return dests.length;
  });
  ipcMain.handle('out:stream-stop', (_e, canvasKey, ids) => { outputs.stopStreaming(canvasKey, ids); return true; });
  ipcMain.handle('out:record-start', (_e, canvasKey) => {
    const r = store.settings.recording;
    outputs.startRecording(canvasKey, { dir: r.dir, format: r.format });
    return true;
  });
  ipcMain.handle('out:record-stop', (_e, canvasKey) => outputs.stopRecording(canvasKey));
  ipcMain.handle('out:status', () => outputs.status());
  ipcMain.handle('app:metrics', () => {
    const m = app.getAppMetrics();
    const cpu = m.reduce((a, p) => a + (p.cpu ? p.cpu.percentCPUUsage : 0), 0);
    const mem = m.reduce((a, p) => a + (p.memory ? p.memory.workingSetSize : 0), 0);
    return { cpu, memMB: mem / 1024 };
  });
  ipcMain.handle('app:log', (_e, line) => { log('[ui] ' + line); });
  // For the video diagnostics: is drawing and video decoding on the graphics card?
  ipcMain.handle('app:gpu', async () => {
    let info = null;
    try { info = await app.getGPUInfo('basic'); } catch (e) { /* not available */ }
    const dev = info && info.gpuDevice ? info.gpuDevice.find((d) => d.active) || info.gpuDevice[0] : null;
    return { features: app.getGPUFeatureStatus(), device: dev ? { vendorId: dev.vendorId, deviceId: dev.deviceId, driver: dev.driverVersion || '', description: dev.deviceString || '' } : null };
  });

  // ---- chat ----
  ipcMain.handle('titles:status', () => titles.status());
  ipcMain.handle('titles:connect', async (_e, platform, creds = {}) => {
    const done = (r) => sendToUI('titles:connected', { platform, ...r, status: titles.status() });
    if (platform === 'twitch') return titles.connectTwitch(creds.clientId, done);
    if (platform === 'youtube') return titles.connectYouTube(creds.clientId, creds.secret, done);
    throw new Error('Unknown platform');
  });
  ipcMain.handle('titles:cancel', (_e, platform) => { titles.cancel(platform); return titles.status(); });
  ipcMain.handle('titles:disconnect', (_e, platform) => titles.disconnect(platform));
  ipcMain.handle('titles:apply', (_e, title, platforms) => titles.apply(String(title || ''), platforms || []));
  ipcMain.handle('chat:resolveYouTube', (_e, input) => resolveYouTubeLive(input));
  ipcMain.handle('chat:announce', async (_e, webhook, text) => {
    if (!/^https:\/\/(?:\w+\.)?(discord|discordapp)\.com\/api\/webhooks\//.test(webhook)) throw new Error('That isn’t a Discord webhook URL');
    const res = await net.fetch(webhook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: text, username: 'Cue Stream' }) });
    if (!res.ok) throw new Error(`Discord answered ${res.status}`);
    return true;
  });

  // ---- browser sources ----
  ipcMain.handle('browser:create', (_e, opts) => browsers.create(opts));
  ipcMain.handle('browser:refresh', (_e, id) => browsers.refresh(id));
  ipcMain.handle('browser:audio', (_e, id, on) => browsers.setAudio(id, on));
  ipcMain.handle('browser:destroy', (_e, id) => browsers.destroy(id));

  // ---- show ----
  ipcMain.on('show:ready', (e) => { if (win && e.sender === win.webContents) showReady = true; });

  // ---- phone cameras ----
  ipcMain.handle('phones:start', (_e, cfg) => phones.start(cfg));
  ipcMain.handle('phones:stop', () => phones.stop());
  ipcMain.handle('phones:info', () => phones.info());
  ipcMain.handle('phones:answer', (_e, id, sdp) => phones.answer(id, sdp));
  ipcMain.on('phones:command', (_e, id, cmd) => phones.command(id, cmd));
}

// CueCam (phone + webcam relay) runs inside Cue Stream. Idle cameras cost nothing; if the standalone
// CueCam app already owns the ports, Cue Stream simply connects to that one instead.
let cuecam = null;
function startCueCam() {
  try {
    require('../../cuecam/server').start({ dataDir: path.join(app.getPath('userData'), 'CueCam') })
      .then((s) => { cuecam = s; log(`CueCam relay on http://127.0.0.1:${s.httpPort}`); })
      .catch((e) => log('CueCam relay not started: ' + (e && e.message)));
  } catch (e) { log('CueCam relay not started: ' + (e && e.message)); }
}

app.whenReady().then(() => {
  migrateFromStreamBuddy();
  store = new Store({ dir: app.getPath('userData'), videosDir: app.getPath('videos'), safeStorage });
  if (store.dropUnreadableKeys()) log('some copied stream keys could not be read and must be entered again');
  titles = new Titles({ dir: app.getPath('userData'), safeStorage, openExternal: (u) => shell.openExternal(u), log });
  outputs = new OutputManager({ ffmpegPath, log });
  stems = new StemManager({ log: (l) => log(l), ffmpegPath });
  browsers = new BrowserSources(() => (win ? win.webContents : null));
  outputs.on('status', (s) => sendToUI('out:status', s));
  outputs.on('encoder-exit', (e) => sendToUI('out:encoder-exit', e));
  outputs.on('recording-saved', (e) => { stems.videoSaved(e); sendToUI('out:recording-saved', e); });
  outputs.on('recording-started', (e) => stems.videoStarted(e));
  startCueCam();
  phones = new PhoneCams({ dir: app.getPath('userData'), log, send: (ch, p) => sendToUI(ch, p) });
  show.setup({
    onCloseNow: () => finishClose(),
    onCloseCancelled: () => { if (win) win.__closing = false; },
  });
  log(`Cue Stream ${app.getVersion()} on ${process.platform}/${process.arch}, ffmpeg: ${ffmpegPath}`);
  encodersPromise = probeEncoders(ffmpegPath).then((r) => {
    log('encoders: ' + JSON.stringify(r.encoders.map((e) => e.id)) + ' rtmps: ' + r.rtmps);
    outputs.supportsRtmps = r.rtmps !== false;
    return r;
  });

  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => {
    cb(['media', 'display-capture', 'fullscreen', 'clipboard-sanitized-write', 'speaker-selection', 'midi'].includes(permission));
  });
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => ['media', 'display-capture', 'fullscreen', 'clipboard-sanitized-write', 'speaker-selection', 'midi'].includes(permission));

  // Fallback path for screen / desktop-audio capture via getDisplayMedia.
  session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
    const t = pendingDisplay;
    pendingDisplay = null;
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen', 'window'] });
      const src = (t && t.id && sources.find((s) => s.id === t.id)) || sources.find((s) => s.id.startsWith('screen')) || sources[0];
      if (!src) { callback({}); return; }
      const res = { video: src };
      if (t && t.audio && process.platform === 'win32') res.audio = 'loopback';
      callback(res);
    } catch (e) { callback({}); }
  });

  if (isMac && app.dock) {
    const icon = nativeImage.createFromPath(path.join(SRC_ROOT, 'renderer', 'assets', 'icon.png'));
    if (!icon.isEmpty() && !app.isPackaged) app.dock.setIcon(icon);
  }
  registerProtocol();
  registerIpc();
  buildMenu();
  createWindow();
  app.on('activate', () => { if (!win) createWindow(); });
});

app.on('window-all-closed', () => {
  if (phones) phones.stop();
  outputs.shutdown().finally(() => {
    store.flush();
    writeLog();
    app.quit();
  });
});

app.on('before-quit', () => {
  try { store.flush(); } catch (e) { /* ignore */ }
  if (cuecam) { try { cuecam.stop(); } catch (e) { /* ignore */ } }
});
