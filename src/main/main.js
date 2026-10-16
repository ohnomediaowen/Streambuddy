'use strict';
const { app, BrowserWindow, ipcMain, dialog, desktopCapturer, protocol, session, shell, Menu, safeStorage, systemPreferences, nativeImage, net } = require('electron');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');

const { OutputManager, joinStreamUrl } = require('./outputs');
const { Store, PLATFORM_PRESETS, defaultCollection } = require('./store');
const { findFfmpeg, probeEncoders } = require('./ffmpeg');
const { importObsCollection, findObsCollections } = require('./obsImport');
const { BrowserSources } = require('./browserSources');

const SRC_ROOT = path.join(__dirname, '..'); // .../src
const isMac = process.platform === 'darwin';

protocol.registerSchemesAsPrivileged([
  { scheme: 'sb', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
]);

let win = null;
let store = null;
let outputs = null;
let browsers = null;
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
    backgroundColor: '#0e1016', title: 'Stream Buddy', show: false,
    icon: path.join(SRC_ROOT, 'renderer', 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false,
      webviewTag: true, // embedded platform chats
    },
  });
  win.once('ready-to-show', () => win.show());
  win.loadURL('sb://app/renderer/index.html');
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('sb://app/')) e.preventDefault(); });
  win.on('close', (e) => {
    if (win.__forceClose || !anyLive()) return;
    e.preventDefault();
    const choice = dialog.showMessageBoxSync(win, {
      type: 'warning', buttons: ['Stop and quit', 'Cancel'], defaultId: 1, cancelId: 1,
      message: 'You are live or recording.', detail: 'Quitting will end your streams and finish any recordings.',
    });
    if (choice === 0) {
      win.__forceClose = true;
      outputs.shutdown().finally(() => { if (win && !win.isDestroyed()) win.close(); });
    }
  });
  win.on('closed', () => { win = null; browsers.destroyAll(); });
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
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    {
      label: 'File',
      submenu: [
        { label: 'Import OBS Scene Collection…', accelerator: 'CmdOrCtrl+I', click: send('import-obs') },
        { label: 'Export Scene Collection…', click: send('export') },
        { label: 'New Scene Collection', click: send('new-collection') },
        { type: 'separator' },
        { label: 'Open Recordings Folder', click: () => shell.openPath(store.settings.recording.dir) },
        { label: 'Settings…', accelerator: 'CmdOrCtrl+,', click: send('settings') },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' },
      ],
    },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [{ role: 'reload' }, { role: 'toggleDevTools' }, { type: 'separator' }, { role: 'togglefullscreen' }],
    },
    {
      label: 'Help',
      submenu: [
        { label: 'Stream Buddy on GitHub', click: () => shell.openExternal('https://github.com/ohnomediaowen/Streambuddy') },
        { label: 'Show Log File', click: () => { const f = writeLog(); if (f) shell.showItemInFolder(f); } },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function writeLog() {
  try {
    const f = path.join(app.getPath('userData'), 'streambuddy.log');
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
      obs: [{ name: 'OBS Scene Collection', extensions: ['json'] }],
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

  ipcMain.handle('obs:find', () => findObsCollections());
  ipcMain.handle('obs:import', (_e, { file, baseWidth, baseHeight }) => {
    const json = fs.readFileSync(file, 'utf8');
    const V = store.settings.canvases.vertical;
    return importObsCollection(json, { baseWidth, baseHeight, verticalWidth: V.width, verticalHeight: V.height });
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
    const r = await dialog.showSaveDialog(win, { defaultPath: `${store.collection.name || 'Stream Buddy'}.streambuddy.json`, filters: [{ name: 'Stream Buddy collection', extensions: ['json'] }] });
    if (r.canceled) return null;
    fs.writeFileSync(r.filePath, JSON.stringify(store.collection, null, 2));
    return r.filePath;
  });
  ipcMain.handle('collection:importNative', (_e, file) => {
    const c = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!c || !Array.isArray(c.scenes) || !c.sources) throw new Error('Not a Stream Buddy collection');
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

  // ---- chat ----
  ipcMain.handle('chat:resolveYouTube', (_e, input) => resolveYouTubeLive(input));
  ipcMain.handle('chat:announce', async (_e, webhook, text) => {
    if (!/^https:\/\/(?:\w+\.)?(discord|discordapp)\.com\/api\/webhooks\//.test(webhook)) throw new Error('That isn’t a Discord webhook URL');
    const res = await net.fetch(webhook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: text, username: 'Stream Buddy' }) });
    if (!res.ok) throw new Error(`Discord answered ${res.status}`);
    return true;
  });

  // ---- browser sources ----
  ipcMain.handle('browser:create', (_e, opts) => browsers.create(opts));
  ipcMain.handle('browser:refresh', (_e, id) => browsers.refresh(id));
  ipcMain.handle('browser:audio', (_e, id, on) => browsers.setAudio(id, on));
  ipcMain.handle('browser:destroy', (_e, id) => browsers.destroy(id));
}

app.whenReady().then(() => {
  store = new Store({ dir: app.getPath('userData'), videosDir: app.getPath('videos'), safeStorage });
  outputs = new OutputManager({ ffmpegPath, log });
  browsers = new BrowserSources(() => (win ? win.webContents : null));
  outputs.on('status', (s) => sendToUI('out:status', s));
  outputs.on('encoder-exit', (e) => sendToUI('out:encoder-exit', e));
  outputs.on('recording-saved', (e) => sendToUI('out:recording-saved', e));
  log(`Stream Buddy ${app.getVersion()} on ${process.platform}/${process.arch}, ffmpeg: ${ffmpegPath}`);
  encodersPromise = probeEncoders(ffmpegPath).then((r) => {
    log('encoders: ' + JSON.stringify(r.encoders.map((e) => e.id)) + ' rtmps: ' + r.rtmps);
    outputs.supportsRtmps = r.rtmps !== false;
    return r;
  });

  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => {
    cb(['media', 'display-capture', 'fullscreen', 'clipboard-sanitized-write', 'speaker-selection'].includes(permission));
  });
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => ['media', 'display-capture', 'fullscreen', 'clipboard-sanitized-write', 'speaker-selection'].includes(permission));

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
  outputs.shutdown().finally(() => {
    store.flush();
    writeLog();
    app.quit();
  });
});

app.on('before-quit', () => { try { store.flush(); } catch (e) { /* ignore */ } });
