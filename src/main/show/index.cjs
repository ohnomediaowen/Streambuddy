// Show control (the cue list, sound pad, playlists and video output) inside Cue Stream.
// Adapted from Cueline's main process. The studio window is the show window: the Show tab
// runs the cue engine in a same-origin frame, so its audio and video can feed the stream.
const { app, BrowserWindow, Menu, dialog, ipcMain, shell, session, protocol, screen } = require('electron');
const { Readable } = require('node:stream');
const dgram = require('node:dgram');
const os = require('node:os');
const crypto = require('node:crypto');
const { writeZip, extractZip } = require('./zip.cjs');
const { createRemote } = require('./remote.cjs');
const path = require('node:path');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');

const isMac = process.platform === 'darwin';
const SHOW_EXT = 'cueline';
const AUDIO_EXTS = ['wav', 'wave', 'aif', 'aiff', 'aifc', 'mp3', 'm4a', 'aac', 'flac', 'ogg', 'oga', 'opus'];
const VIDEO_EXTS = ['mp4', 'm4v', 'mov', 'webm', 'mkv', 'ogv'];
const IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'avif'];
const MEDIA_MIME = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.ogv': 'video/ogg',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.svg': 'image/svg+xml', '.avif': 'image/avif',
  '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg',
};

const RENDERER_DIR = path.join(__dirname, '..', '..', 'show');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json',
};

// media://local/<encoded absolute path> streams video and images (with byte ranges, so seeking works).
function registerMediaProtocol() {
  protocol.handle('media', async (request) => {
    const { pathname } = new URL(request.url);
    const file = decodeURIComponent(pathname.slice(1));
    const type = MEDIA_MIME[path.extname(file).toLowerCase()];
    if (!type) return new Response('Unsupported media type', { status: 415 });
    let size;
    try { size = (await fs.stat(file)).size; } catch { return new Response('Not found', { status: 404 }); }
    const range = request.headers.get('range');
    const m = range && /bytes=(\d*)-(\d*)/.exec(range);
    if (m && (m[1] || m[2])) {
      let start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
      let end = m[1] && m[2] ? Number(m[2]) : size - 1;
      end = Math.min(end, size - 1);
      if (start > end) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
      return new Response(Readable.toWeb(fsSync.createReadStream(file, { start, end })), {
        status: 206,
        headers: { 'Content-Type': type, 'Content-Length': String(end - start + 1), 'Content-Range': `bytes ${start}-${end}/${size}`, 'Accept-Ranges': 'bytes', 'Access-Control-Allow-Origin': '*' },
      });
    }
    return new Response(Readable.toWeb(fsSync.createReadStream(file)), {
      status: 200,
      headers: { 'Content-Type': type, 'Content-Length': String(size), 'Accept-Ranges': 'bytes', 'Access-Control-Allow-Origin': '*' },
    });
  });
}

let mainWindow = null;
let pendingOpenPath = null;
let allowClose = false;
let quitting = false;

function showPathFromArgv(argv) {
  return argv.slice(1).find((a) => a.toLowerCase().endsWith(`.${SHOW_EXT}`) && fsSync.existsSync(a)) || null;
}

let hooks = { onCloseNow: () => {}, onCloseCancelled: () => {} };

// The studio window doubles as the show window.
function attachWindow(win) {
  mainWindow = win;
  allowClose = false;
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
    closeOutput();
    if (padWin && !padWin.isDestroyed()) padWin.destroy();
    if (plWin && !plWin.isDestroyed()) plWin.destroy();
  });
}

// Asks the show to check for unsaved changes. It answers through app:close-now or app:close-cancelled.
function requestClose() {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  mainWindow.webContents.send('app:close-request');
  return true;
}

function openPath(p) {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isLoading()) mainWindow.webContents.send('app:open-path', p);
  else pendingOpenPath = p;
}

const NATIVE_EDIT = new Set(['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll']);

function send(command, arg) {
  if (command.startsWith('settings:')) { arg = command.slice(9); command = 'settings'; }
  const focused = BrowserWindow.getFocusedWindow();
  // Text editing in the sound pad window stays in that window; everything else goes to the show.
  for (const w of [padWin, plWin]) {
    if (focused && w && focused === w) {
      if (NATIVE_EDIT.has(command)) { w.webContents[command](); return; }
      if (command === 'delete') return;
    }
  }
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('show:menu', command, arg);
}

// ---------- network link: mirror keystrokes between computers on the same network ----------
// Each computer broadcasts small JSON messages over UDP. Computers with the same link name act on
// each other's GO, stop, pause, playhead and trigger-key presses, while each runs its own show.

const NET = { sock: null, cfg: null, id: crypto.randomUUID(), seq: 0, seen: new Map(), peers: new Map(), hello: null, error: null, status: {} };
const PEER_TIMEOUT = 3500;

function broadcastAddresses() {
  const out = new Set(['255.255.255.255']);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal || !a.netmask) continue;
      const ip = a.address.split('.').map(Number);
      const mask = a.netmask.split('.').map(Number);
      out.add(ip.map((b, i) => (b & mask[i]) | (~mask[i] & 255)).join('.'));
    }
  }
  return [...out];
}

function localAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  return out;
}

function netState() {
  const now = Date.now();
  return {
    enabled: !!NET.sock,
    error: NET.error,
    hostname: os.hostname(),
    addresses: localAddresses(),
    version: app.getVersion(),
    peers: [...NET.peers.values()].filter((p) => now - p.lastSeen < PEER_TIMEOUT).map((p) => ({ ...p, ago: Math.round((now - p.lastSeen) / 1000) })),
  };
}

function notifyNet() {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('net:state', netState());
}

function netPacket(kind, action = null) {
  return Buffer.from(JSON.stringify({
    app: 'cueline', v: 1, kind, group: NET.cfg.group, from: NET.id, name: NET.cfg.name, seq: ++NET.seq,
    version: app.getVersion(), status: NET.status, action,
  }));
}

function netTransmit(buf) {
  if (!NET.sock) return;
  const port = NET.cfg.port;
  const targets = [...broadcastAddresses(), ...(NET.cfg.peers || [])];
  for (const host of targets) NET.sock.send(buf, port, host, () => {});
}

function netStop() {
  clearInterval(NET.hello);
  NET.hello = null;
  if (NET.sock) { try { NET.sock.close(); } catch { /* already closed */ } }
  NET.sock = null;
  NET.peers.clear();
}

function netStart(cfg) {
  netStop();
  NET.error = null;
  NET.cfg = {
    enabled: !!cfg?.enabled,
    group: String(cfg?.group || 'show').trim().toLowerCase() || 'show',
    name: String(cfg?.name || os.hostname()).slice(0, 60),
    port: Math.min(65535, Math.max(1024, Number(cfg?.port) || 53535)),
    receive: cfg?.receive !== false,
    peers: String(cfg?.peers || '').split(/[\s,;]+/).map((x) => x.trim()).filter((x) => /^[\w.-]+$/.test(x)),
  };
  if (!NET.cfg.enabled) { notifyNet(); return netState(); }
  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  NET.sock = sock;
  sock.on('error', (e) => { NET.error = e.code === 'EADDRINUSE' ? `Port ${NET.cfg.port} is in use` : String(e.message || e); netStop(); notifyNet(); });
  sock.on('message', (buf, rinfo) => {
    let msg;
    try { msg = JSON.parse(buf.toString('utf8')); } catch { return; }
    if (msg?.app !== 'cueline' || msg.from === NET.id || msg.group !== NET.cfg.group) return;
    const last = NET.seen.get(msg.from) || 0;
    if (msg.seq <= last && msg.seq > last - 1000) return; // duplicate (each message is sent twice)
    NET.seen.set(msg.from, msg.seq);
    const prev = NET.peers.get(msg.from);
    const peer = { id: msg.from, name: String(msg.name || 'Cueline'), address: rinfo.address, version: String(msg.version || ''), status: msg.status || {}, lastSeen: Date.now() };
    NET.peers.set(msg.from, peer);
    if (!prev || JSON.stringify(prev.status) !== JSON.stringify(peer.status) || prev.version !== peer.version) notifyNet();
    if (msg.kind === 'action' && msg.action && NET.cfg.receive && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('net:action', { ...msg.action, fromName: msg.name });
    }
  });
  sock.bind(NET.cfg.port, () => {
    try { sock.setBroadcast(true); } catch { /* ignore */ }
    const hello = () => {
      netTransmit(netPacket('hello'));
      const now = Date.now();
      let changed = false;
      for (const [id, p] of NET.peers) if (now - p.lastSeen > PEER_TIMEOUT) { NET.peers.delete(id); changed = true; }
      if (changed) notifyNet();
    };
    hello();
    NET.hello = setInterval(hello, 1000);
    notifyNet();
  });
  return netState();
}

ipcMain.handle('net:configure', (_e, cfg) => netStart(cfg));
ipcMain.handle('net:state', () => netState());
// The renderer's role, show and playhead, shared with peers in every heartbeat.
ipcMain.on('net:status', (_e, status) => { NET.status = status && typeof status === 'object' ? status : {}; });
ipcMain.on('net:send', (_e, action) => {
  if (!NET.sock) return;
  const buf = netPacket('action', action);
  netTransmit(buf);
  setTimeout(() => netTransmit(buf), 15); // a second copy in case one is dropped; receivers ignore duplicates
});

// ---------- remote control (iPad, Stream Deck, Companion) ----------

const remote = createRemote({ rendererDir: RENDERER_DIR, getWindow: () => mainWindow, deckFile: () => path.join(app.getPath('userData'), 'remote-deck.json') });
ipcMain.handle('remote:configure', (_e, cfg) => remote.configure(cfg));
ipcMain.handle('remote:info', () => remote.info());
ipcMain.on('remote:state', (_e, st) => { if (st && typeof st === 'object') remote.setState(st); });
ipcMain.on('remote:frame', (_e, kind, bytes) => remote.setFrame(kind, bytes));
app.on('before-quit', () => remote.stop());

// ---------- Windows Firewall ----------
// Remotes (iPad, phones, Companion) connect in over the network, which Windows Firewall blocks
// unless Cue Stream is allowed. Clicking Cancel on Windows' first "allow access" prompt even adds
// rules that BLOCK Cue Stream, and block rules win over allow rules. So: report what's there, and
// on request (one admin prompt) remove Cue Stream's block rules and allow it on every network type.
const firewall = require('./firewall.cjs');
ipcMain.handle('remote:firewall-status', () => (process.platform === 'win32' ? firewall.status(process.execPath) : { supported: false }));
ipcMain.handle('remote:firewall-fix', () => {
  if (process.platform !== 'win32') return { ok: false, error: 'Only needed on Windows' };
  const info = remote.info() || {};
  return firewall.fix(process.execPath, { ports: [info.port || 53080, 8765] });
});

// ---------- window state (remembered between launches) ----------

function stateFile() { return path.join(app.getPath('userData'), 'window-state.json'); }
function loadState() {
  try { return JSON.parse(fsSync.readFileSync(stateFile(), 'utf8')); } catch { return {}; }
}
function saveState(patch) {
  try { fsSync.writeFileSync(stateFile(), JSON.stringify({ ...loadState(), ...patch })); } catch { /* not critical */ }
}

// ---------- sound pad window ----------

let padWin = null;

function notifyPadState() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('pad:state', { open: !!(padWin && !padWin.isDestroyed()), onTop: !!loadState().pad?.onTop });
  }
}

function openPad() {
  if (padWin && !padWin.isDestroyed()) { padWin.show(); padWin.focus(); return true; }
  const st = loadState().pad || {};
  const visible = st.x != null && screen.getAllDisplays().some((d) => {
    const b = d.workArea;
    return st.x < b.x + b.width - 40 && st.x + (st.width || 0) > b.x + 40 && st.y >= b.y - 20 && st.y < b.y + b.height - 40;
  });
  padWin = new BrowserWindow({
    width: st.width || 760,
    height: st.height || 560,
    ...(visible ? { x: st.x, y: st.y } : {}),
    minWidth: 360,
    minHeight: 280,
    title: 'Sound Pad',
    backgroundColor: '#15181f',
    alwaysOnTop: !!st.onTop,
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'pad-preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  if (!isMac) padWin.setMenuBarVisibility(false);
  padWin.loadURL('sb://app/show/pad.html');
  padWin.once('ready-to-show', () => padWin?.show());
  let t = null;
  const remember = () => {
    clearTimeout(t);
    t = setTimeout(() => {
      if (!padWin || padWin.isDestroyed()) return;
      saveState({ pad: { ...(loadState().pad || {}), ...padWin.getBounds() } });
    }, 400);
  };
  padWin.on('move', remember);
  padWin.on('resize', remember);
  const win = padWin;
  win.on('closed', () => { if (padWin === win) padWin = null; notifyPadState(); });
  notifyPadState();
  return true;
}

function closePad() {
  if (padWin && !padWin.isDestroyed()) padWin.close();
  return false;
}

function togglePad() {
  return padWin && !padWin.isDestroyed() ? closePad() : openPad();
}

app.on('before-quit', () => netStop());

ipcMain.handle('pad:open', () => openPad());
ipcMain.handle('pad:close', () => closePad());
ipcMain.handle('pad:toggle', () => togglePad());
ipcMain.handle('pad:set-on-top', (_e, on) => {
  saveState({ pad: { ...(loadState().pad || {}), onTop: !!on } });
  if (padWin && !padWin.isDestroyed()) padWin.setAlwaysOnTop(!!on);
  notifyPadState();
  return !!on;
});
ipcMain.handle('pad:state', () => ({ open: !!(padWin && !padWin.isDestroyed()), onTop: !!loadState().pad?.onTop }));
// Messages between the show window (which plays the audio) and the pad window (the buttons).
ipcMain.on('pad:to-main', (_e, msg) => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('pad:msg', msg); });
ipcMain.on('pad:to-pad', (_e, msg) => { if (padWin && !padWin.isDestroyed()) padWin.webContents.send('pad:msg', msg); });

// ---------- playlist window ----------
// Background music. Like the sound pad, the show window plays the audio and owns the data;
// this window is the controls.

let plWin = null;

function notifyPlaylistState() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('playlist:state', { open: !!(plWin && !plWin.isDestroyed()), onTop: !!loadState().playlist?.onTop });
  }
}

function openPlaylist() {
  if (plWin && !plWin.isDestroyed()) { plWin.show(); plWin.focus(); return true; }
  const st = loadState().playlist || {};
  const visible = st.x != null && screen.getAllDisplays().some((d) => {
    const b = d.workArea;
    return st.x < b.x + b.width - 40 && st.x + (st.width || 0) > b.x + 40 && st.y >= b.y - 20 && st.y < b.y + b.height - 40;
  });
  plWin = new BrowserWindow({
    width: st.width || 640,
    height: st.height || 620,
    ...(visible ? { x: st.x, y: st.y } : {}),
    minWidth: 420,
    minHeight: 360,
    title: 'Playlist',
    backgroundColor: '#15181f',
    alwaysOnTop: !!st.onTop,
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'playlist-preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  if (!isMac) plWin.setMenuBarVisibility(false);
  plWin.loadURL('sb://app/show/playlist.html');
  plWin.once('ready-to-show', () => plWin?.show());
  let t = null;
  const remember = () => {
    clearTimeout(t);
    t = setTimeout(() => {
      if (!plWin || plWin.isDestroyed()) return;
      saveState({ playlist: { ...(loadState().playlist || {}), ...plWin.getBounds() } });
    }, 400);
  };
  plWin.on('move', remember);
  plWin.on('resize', remember);
  const win = plWin;
  win.on('closed', () => { if (plWin === win) plWin = null; notifyPlaylistState(); });
  notifyPlaylistState();
  return true;
}

function closePlaylist() {
  if (plWin && !plWin.isDestroyed()) plWin.close();
  return false;
}

function togglePlaylist() {
  return plWin && !plWin.isDestroyed() ? closePlaylist() : openPlaylist();
}

ipcMain.handle('playlist:open', () => openPlaylist());
ipcMain.handle('playlist:close', () => closePlaylist());
ipcMain.handle('playlist:toggle', () => togglePlaylist());
ipcMain.handle('playlist:set-on-top', (_e, on) => {
  saveState({ playlist: { ...(loadState().playlist || {}), onTop: !!on } });
  if (plWin && !plWin.isDestroyed()) plWin.setAlwaysOnTop(!!on);
  notifyPlaylistState();
  return !!on;
});
ipcMain.handle('playlist:state', () => ({ open: !!(plWin && !plWin.isDestroyed()), onTop: !!loadState().playlist?.onTop }));
ipcMain.on('playlist:to-main', (_e, msg) => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('playlist:msg', msg); });
ipcMain.on('playlist:to-window', (_e, msg) => { if (plWin && !plWin.isDestroyed()) plWin.webContents.send('playlist:msg', msg); });

function menuSections() {
  const item = (label, command, accelerator, extra = {}) => ({ label, accelerator, click: () => send(command), ...extra });
  const display = (label, command, accelerator) => item(label, command, accelerator, { registerAccelerator: false });

  const template = [
    ...(isMac ? [{
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        item('Settings…', 'settings', 'CmdOrCtrl+,'),
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    }] : []),
    {
      label: 'File',
      submenu: [
        item('New Show', 'new', 'CmdOrCtrl+N'),
        item('Open…', 'open', 'CmdOrCtrl+O'),
        ...(isMac ? [{ role: 'recentDocuments', submenu: [{ role: 'clearRecentDocuments' }] }] : []),
        { type: 'separator' },
        item('Save', 'save', 'CmdOrCtrl+S'),
        item('Save As…', 'saveAs', 'CmdOrCtrl+Shift+S'),
        item('Collect Media Into Show Folder…', 'collectMedia'),
        item('Relink Missing Media…', 'relinkMedia'),
        { type: 'separator' },
        item('Export Show Package…', 'exportPackage', 'CmdOrCtrl+Shift+E'),
        item('Import Show Package…', 'importPackage'),
        { type: 'separator' },
        item('Import Media…', 'importMedia', 'CmdOrCtrl+I'),
        ...(isMac ? [] : [{ type: 'separator' }, item('Settings…', 'settings', 'CmdOrCtrl+,'), { type: 'separator' }, { role: 'quit', label: 'Exit' }]),
      ],
    },
    {
      label: 'Edit',
      submenu: [
        item('Undo', 'undo', 'CmdOrCtrl+Z'),
        item('Redo', 'redo', isMac ? 'Cmd+Shift+Z' : 'Ctrl+Y'),
        { type: 'separator' },
        item('Cut', 'cut', 'CmdOrCtrl+X'),
        item('Copy', 'copy', 'CmdOrCtrl+C'),
        item('Paste', 'paste', 'CmdOrCtrl+V'),
        item('Paste as Separate Copy (Studio)', 'pasteCopy', 'CmdOrCtrl+Shift+V'),
        item('Duplicate', 'duplicate', 'CmdOrCtrl+D'),
        display('Delete', 'delete', isMac ? 'Backspace' : 'Delete'),
        { type: 'separator' },
        item('Select All', 'selectAll', 'CmdOrCtrl+A'),
        item('Find Cue…', 'find', 'CmdOrCtrl+F'),
        { type: 'separator' },
        item('Renumber Selected Cues…', 'renumber'),
      ],
    },
    {
      label: 'Cue',
      submenu: [
        item('New Audio Cue', 'new:audio', 'CmdOrCtrl+1'),
        item('New Video Cue', 'new:video', 'CmdOrCtrl+2'),
        item('New Image Cue', 'new:image', 'CmdOrCtrl+3'),
        item('New Fade Cue', 'new:fade', 'CmdOrCtrl+4'),
        item('New Wait Cue', 'new:wait', 'CmdOrCtrl+5'),
        item('New Group Cue', 'new:group', 'CmdOrCtrl+6'),
        item('New Start Cue', 'new:start', 'CmdOrCtrl+7'),
        item('New Stop Cue', 'new:stop', 'CmdOrCtrl+8'),
        item('New Memo Cue', 'new:memo', 'CmdOrCtrl+9'),
        item('New Pause Cue', 'new:pause'),
        item('New Go To Cue', 'new:goto'),
        item('New Broadcast Cue (scene, go live, record)', 'new:broadcast', 'CmdOrCtrl+0'),
        { type: 'separator' },
        item('Fade Out Selected Cue', 'fadeOutSelected', 'CmdOrCtrl+Shift+F'),
        item('Fade Out All Audio Cues', 'fadesBetweenAudio'),
        item('Group Selected Cues', 'groupSelection', 'CmdOrCtrl+G'),
        item('Ungroup', 'ungroup', 'CmdOrCtrl+Shift+G'),
        { type: 'separator' },
        item('Toggle Armed', 'toggleArmed', 'CmdOrCtrl+Shift+A'),
        item('Set Playhead to Selected Cue', 'playheadToSelection', 'CmdOrCtrl+Return'),
        { type: 'separator' },
        item('New Cue List', 'newList', 'CmdOrCtrl+Shift+N'),
        item('Rename Cue List…', 'renameList'),
        item('Delete Cue List', 'deleteList'),
      ],
    },
    {
      label: 'Playback',
      submenu: [
        display('GO', 'go', 'Space'),
        item('Clear Standby', 'clearStandby'),
        display('Stop All (press twice to stop instantly)', 'stopAll', 'Escape'),
        item('Pause All', 'pauseAll', 'CmdOrCtrl+P'),
        item('Resume All', 'resumeAll', 'CmdOrCtrl+R'),
        { type: 'separator' },
        item('Preview Selected Cue', 'preview', 'CmdOrCtrl+Shift+P'),
        display('Playhead Up', 'playheadUp', 'Up'),
        display('Playhead Down', 'playheadDown', 'Down'),
        display('Playhead to Top', 'playheadTop', 'Home'),
        { type: 'separator' },
        item('Show Mode (lock editing)', 'toggleShowMode', 'CmdOrCtrl+L'),
      ],
    },
    {
      label: 'Video',
      submenu: [
        item('Open Video Output', 'videoOpen', 'CmdOrCtrl+Shift+O'),
        item('Close Video Output', 'videoClose'),
        item('Clear Video Output', 'videoClear'),
        { type: 'separator' },
        item('Identify Displays', 'videoIdentify'),
        item('Video Settings…', 'settings:video'),
      ],
    },
    {
      label: 'View',
      submenu: [
        item('Toggle Inspector', 'toggleInspector', 'CmdOrCtrl+Alt+I'),
        item('Toggle Active Cues', 'toggleActive', 'CmdOrCtrl+Alt+A'),
        item('Toggle Transport Bar', 'toggleTransport', 'CmdOrCtrl+Alt+T'),
        { type: 'separator' },
        { label: 'Sound Pad', accelerator: 'CmdOrCtrl+B', click: () => togglePad() },
        { label: 'Playlist', accelerator: 'CmdOrCtrl+J', click: () => togglePlaylist() },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        ...(app.isPackaged ? [] : [{ role: 'toggleDevTools' }]),
      ],
    },
    { role: 'windowMenu' },
    {
      role: 'help',
      submenu: [
        item('Keyboard Shortcuts', 'shortcuts', 'CmdOrCtrl+/'),
        
        ...(isMac ? [] : [{ label: 'About Cue Stream', click: () => send('about') }]),
      ],
    },
  ];
  return template;
}

// ---------- video output window ----------

let outputWin = null;
let outputReady = false;
let outputQueue = [];
let outputInfo = null;

function displayList() {
  const primary = screen.getPrimaryDisplay();
  const control = mainWindow ? screen.getDisplayMatching(mainWindow.getBounds()) : primary;
  return screen.getAllDisplays().map((d, i) => ({
    id: String(d.id),
    label: `${d.label || `Display ${i + 1}`} (${d.size.width}×${d.size.height})`,
    index: i + 1,
    primary: d.id === primary.id,
    control: d.id === control.id,
    bounds: d.bounds,
  }));
}

function outputState() {
  return outputWin && !outputWin.isDestroyed()
    ? { open: true, ...outputInfo }
    : { open: false };
}

function notifyOutputState() {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('video:state', outputState());
}

function openOutput({ displayId = null, windowed = false, background = '#000000' } = {}) {
  const displays = screen.getAllDisplays();
  const primary = screen.getPrimaryDisplay();
  const control = mainWindow ? screen.getDisplayMatching(mainWindow.getBounds()) : primary;
  const d = displays.find((x) => String(x.id) === String(displayId))
    || displays.find((x) => x.id !== control.id)
    || control;
  // Never cover the operator's screen with a full-screen output.
  const forcedWindow = !windowed && d.id === control.id;
  const asWindow = windowed || forcedWindow;
  if (outputWin && !outputWin.isDestroyed()) {
    if (isMac) outputWin.setSimpleFullScreen(false);
    outputWin.setFullScreen(false);
    outputWin.destroy();
  }
  outputReady = false;
  const w = asWindow ? Math.min(960, d.workArea.width) : d.bounds.width;
  const h = asWindow ? Math.round(w * 9 / 16) : d.bounds.height;
  outputWin = new BrowserWindow({
    x: asWindow ? d.workArea.x + Math.round((d.workArea.width - w) / 2) : d.bounds.x,
    y: asWindow ? d.workArea.y + Math.round((d.workArea.height - h) / 2) : d.bounds.y,
    width: w,
    height: h,
    frame: asWindow,
    show: false,
    title: 'Cue Stream Video Output',
    backgroundColor: background,
    autoHideMenuBar: true,
    focusable: asWindow,
    skipTaskbar: !asWindow,
    webPreferences: {
      preload: path.join(__dirname, 'output-preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  outputInfo = { displayId: String(d.id), windowed: asWindow, forcedWindow, label: displayList().find((x) => x.id === String(d.id))?.label || 'Display' };
  outputWin.setMenu(null);
  outputWin.loadURL('sb://app/show/output.html');
  outputWin.once('ready-to-show', () => {
    if (!outputWin) return;
    outputWin.showInactive();
    if (!asWindow) {
      if (isMac) outputWin.setSimpleFullScreen(true);
      else outputWin.setFullScreen(true);
      outputWin.setAlwaysOnTop(true, 'screen-saver');
    }
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.focus();
  });
  const win = outputWin;
  win.on('closed', () => {
    if (outputWin === win) { outputWin = null; outputReady = false; outputQueue = []; notifyOutputState(); }
  });
  notifyOutputState();
  return outputState();
}

function closeOutput() {
  if (outputWin && !outputWin.isDestroyed()) outputWin.destroy();
  outputWin = null;
  outputReady = false;
  outputQueue = [];
  notifyOutputState();
  return outputState();
}

function sendToOutput(cmd) {
  if (!outputWin || outputWin.isDestroyed()) return false;
  if (!outputReady) { outputQueue.push(cmd); return true; }
  outputWin.webContents.send('output:cmd', cmd);
  return true;
}

ipcMain.handle('video:displays', () => displayList());
ipcMain.handle('video:open', (_e, opts) => openOutput(opts || {}));
ipcMain.handle('video:close', () => closeOutput());
ipcMain.handle('video:state', () => outputState());
ipcMain.on('video:cmd', (_e, cmd) => { sendToOutput(cmd); });
ipcMain.on('output:ready', (e) => {
  if (!outputWin || e.sender !== outputWin.webContents) return;
  outputReady = true;
  for (const cmd of outputQueue.splice(0)) outputWin.webContents.send('output:cmd', cmd);
  notifyOutputState();
});
// Keys pressed while the output window has focus go back to the operator's window.
ipcMain.on('output:key', () => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.focus(); });

ipcMain.handle('video:identify', async () => {
  const wins = displayList().map((d) => {
    const w = new BrowserWindow({
      x: d.bounds.x + 40, y: d.bounds.y + 40, width: 360, height: 200, frame: false, transparent: false,
      backgroundColor: '#161a22', alwaysOnTop: true, focusable: false, skipTaskbar: true, show: false,
      webPreferences: { sandbox: true, contextIsolation: true },
    });
    const html = `<body style="margin:0;height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;background:#161a22;color:#e4e7ed;font:600 22px system-ui"><div style="font-size:84px;line-height:1">${d.index}</div><div style="font-size:15px;opacity:.8;margin-top:8px">${d.label.replace(/[<>&]/g, '')}</div></body>`;
    w.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    w.once('ready-to-show', () => w.showInactive());
    return w;
  });
  setTimeout(() => wins.forEach((w) => { if (!w.isDestroyed()) w.destroy(); }), 3000);
  return true;
});

// ---------- IPC ----------

function winFrom(e) {
  return BrowserWindow.fromWebContents(e.sender) || mainWindow;
}

ipcMain.handle('dialog:open-show', async (e) => {
  const r = await dialog.showOpenDialog(winFrom(e), {
    title: 'Open Show',
    properties: ['openFile'],
    filters: [{ name: 'Cueline Show', extensions: [SHOW_EXT] }, { name: 'All Files', extensions: ['*'] }],
  });
  return r.canceled ? null : r.filePaths[0];
});

ipcMain.handle('dialog:save-show', async (e, defaultName) => {
  const r = await dialog.showSaveDialog(winFrom(e), {
    title: 'Save Show',
    defaultPath: defaultName || `Untitled.${SHOW_EXT}`,
    filters: [{ name: 'Cueline Show', extensions: [SHOW_EXT] }],
  });
  if (r.canceled || !r.filePath) return null;
  return r.filePath.toLowerCase().endsWith(`.${SHOW_EXT}`) ? r.filePath : `${r.filePath}.${SHOW_EXT}`;
});

ipcMain.handle('dialog:open-media', async (e, { multiple = true, kind = 'all' } = {}) => {
  const groups = {
    audio: [{ name: 'Audio', extensions: AUDIO_EXTS }],
    video: [{ name: 'Video', extensions: VIDEO_EXTS }],
    image: [{ name: 'Images', extensions: IMAGE_EXTS }],
    clip: [{ name: 'Audio and video', extensions: [...AUDIO_EXTS, ...VIDEO_EXTS] }, { name: 'Audio', extensions: AUDIO_EXTS }, { name: 'Video', extensions: VIDEO_EXTS }],
    all: [
      { name: 'Audio, video and images', extensions: [...AUDIO_EXTS, ...VIDEO_EXTS, ...IMAGE_EXTS] },
      { name: 'Audio', extensions: AUDIO_EXTS },
      { name: 'Video', extensions: VIDEO_EXTS },
      { name: 'Images', extensions: IMAGE_EXTS },
    ],
  };
  const r = await dialog.showOpenDialog(winFrom(e), {
    title: kind === 'all' ? 'Import Media' : kind === 'clip' ? 'Choose Audio or Video' : `Choose ${kind[0].toUpperCase()}${kind.slice(1)}`,
    properties: multiple ? ['openFile', 'multiSelections'] : ['openFile'],
    filters: [...(groups[kind] || groups.all), { name: 'All Files', extensions: ['*'] }],
  });
  return r.canceled ? [] : r.filePaths;
});

ipcMain.handle('dialog:choose-folder', async (e, title) => {
  const r = await dialog.showOpenDialog(winFrom(e), { title, properties: ['openDirectory', 'createDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});

ipcMain.handle('dialog:message', async (e, opts) => {
  const r = await dialog.showMessageBox(winFrom(e), {
    type: opts.type || 'none',
    message: String(opts.message || ''),
    detail: opts.detail ? String(opts.detail) : undefined,
    buttons: opts.buttons || ['OK'],
    defaultId: opts.defaultId ?? 0,
    cancelId: opts.cancelId ?? (opts.buttons ? opts.buttons.length - 1 : 0),
  });
  return r.response;
});

ipcMain.handle('fs:read-text', async (_e, p) => fs.readFile(p, 'utf8'));

ipcMain.handle('fs:write-text', async (_e, p, text) => {
  const tmp = `${p}.tmp-${process.pid}`;
  await fs.writeFile(tmp, text, 'utf8');
  await fs.rename(tmp, p);
  return true;
});

ipcMain.handle('fs:read-binary', async (_e, p) => {
  const buf = await fs.readFile(p);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
});

ipcMain.handle('fs:exists', async (_e, paths) => paths.map((p) => !!p && fsSync.existsSync(p)));
ipcMain.handle('fs:size', async (_e, p) => { try { return (await fs.stat(p)).size; } catch { return -1; } });

ipcMain.handle('fs:copy-into', async (_e, src, destDir) => {
  await fs.mkdir(destDir, { recursive: true });
  const base = path.basename(src);
  let dest = path.join(destDir, base);
  if (path.resolve(src) === path.resolve(dest)) return dest;
  const ext = path.extname(base);
  const stem = base.slice(0, base.length - ext.length);
  let n = 1;
  while (fsSync.existsSync(dest)) {
    dest = path.join(destDir, `${stem} ${++n}${ext}`);
  }
  await fs.copyFile(src, dest);
  return dest;
});

ipcMain.handle('path:relative', (_e, showPath, file) => {
  if (!showPath || !file) return '';
  return path.relative(path.dirname(showPath), file).split(path.sep).join('/');
});

ipcMain.handle('path:dirname', (_e, p) => path.dirname(p));
ipcMain.handle('path:join', (_e, ...parts) => path.join(...parts));

// Looks for files by name inside a folder (a few levels deep). Returns { name: absolutePath }.
async function findByName(folder, names, depth = 4) {
  const want = new Map(names.map((n) => [n.toLowerCase(), n]));
  const found = {};
  const walk = async (dir, d) => {
    if (d < 0 || want.size === 0) return;
    let items;
    try { items = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const it of items) {
      if (it.name.startsWith('.')) continue;
      const full = path.join(dir, it.name);
      if (it.isDirectory()) continue;
      const key = it.name.toLowerCase();
      if (want.has(key)) { found[want.get(key)] = full; want.delete(key); }
    }
    for (const it of items) if (it.isDirectory() && !it.name.startsWith('.') && it.name !== 'node_modules') await walk(path.join(dir, it.name), d - 1);
  };
  await walk(folder, depth);
  return found;
}

// Base name of a path written on either Mac or Windows.
const anyBasename = (p) => String(p || '').split(/[\\/]/).pop();

// Finds media for a cue or pad, in order: the path relative to the show (works when a show folder moves
// between computers), the absolute path, then a file with the same name in or under the show's folder.
ipcMain.handle('path:resolve-media', async (_e, showPath, file, fileRelative) => {
  if (showPath && fileRelative) {
    const rel = path.resolve(path.dirname(showPath), fileRelative.replace(/[\\/]/g, path.sep));
    if (fsSync.existsSync(rel)) return rel;
  }
  if (file && fsSync.existsSync(file)) return file;
  const name = anyBasename(fileRelative || file);
  if (showPath && name) {
    const hit = await findByName(path.dirname(showPath), [name], 3);
    if (hit[name]) return hit[name];
  }
  return file || '';
});

ipcMain.handle('media:find-in-folder', (_e, folder, names) => findByName(folder, names, 6));

// ---------- show packages: one .zip holding the show and all of its media ----------

ipcMain.handle('pkg:export', async (e, { defaultName, showText, files }) => {
  const r = await dialog.showSaveDialog(winFrom(e), {
    title: 'Export Show Package',
    defaultPath: `${defaultName || 'Show'}.zip`,
    filters: [{ name: 'Show package', extensions: ['zip'] }],
  });
  if (r.canceled || !r.filePath) return null;
  const dest = r.filePath.toLowerCase().endsWith('.zip') ? r.filePath : `${r.filePath}.zip`;
  const showName = `${(defaultName || 'Show').replace(/[\\/:*?"<>|]/g, '-')}.cueline`;
  const entries = [{ name: showName, data: Buffer.from(showText, 'utf8') }, ...files.map((f) => ({ name: f.name, file: f.src }))];
  const win = winFrom(e);
  await writeZip(dest, entries, (i, n) => { if (win) win.setProgressBar(i / n); });
  if (win) win.setProgressBar(-1);
  return dest;
});

ipcMain.handle('pkg:import', async (e) => {
  const win = winFrom(e);
  const pick = await dialog.showOpenDialog(win, {
    title: 'Import Show Package',
    properties: ['openFile'],
    filters: [{ name: 'Show package', extensions: ['zip'] }],
  });
  if (pick.canceled || !pick.filePaths[0]) return null;
  const zip = pick.filePaths[0];
  const where = await dialog.showOpenDialog(win, {
    title: 'Choose where to put the show',
    buttonLabel: 'Put Show Here',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (where.canceled || !where.filePaths[0]) return null;
  const base = path.basename(zip).replace(/\.zip$/i, '');
  let dest = path.join(where.filePaths[0], base);
  let n = 1;
  while (fsSync.existsSync(dest)) dest = path.join(where.filePaths[0], `${base} ${++n}`);
  const names = await extractZip(zip, dest, (i, total) => { if (win) win.setProgressBar(i / total); });
  if (win) win.setProgressBar(-1);
  const show = names.find((x) => x.toLowerCase().endsWith('.cueline') && !x.includes('/'))
    || names.find((x) => x.toLowerCase().endsWith('.cueline'));
  if (!show) throw new Error('This package does not contain a Cueline show.');
  return path.join(dest, show);
});

ipcMain.handle('win:set-title', (e, title, edited, filePath) => {
  const win = winFrom(e);
  if (!win) return;
  win.setTitle(title);
  if (isMac) {
    win.setDocumentEdited(!!edited);
    win.setRepresentedFilename(filePath || '');
  }
});

ipcMain.handle('app:add-recent', (_e, p) => { if (p) app.addRecentDocument(p); });

ipcMain.handle('app:info', () => ({
  version: app.getVersion(),
  platform: process.platform,
  electron: process.versions.electron,
  chrome: process.versions.chrome,
}));

ipcMain.handle('app:initial-file', () => {
  const p = pendingOpenPath;
  pendingOpenPath = null;
  return p;
});

ipcMain.handle('app:close-cancelled', () => { quitting = false; hooks.onCloseCancelled(); });

ipcMain.handle('app:close-now', () => {
  allowClose = true;
  hooks.onCloseNow({ quitting });
});

ipcMain.handle('edit:native', (e, cmd) => {
  const wc = e.sender;
  const map = { undo: 'undo', redo: 'redo', cut: 'cut', copy: 'copy', paste: 'paste', selectAll: 'selectAll' };
  if (map[cmd]) wc[map[cmd]]();
});

// ---------- lifecycle ----------

function setup(h) {
  hooks = { ...hooks, ...h };
  registerMediaProtocol();
  const displaysChanged = () => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('video:displays-changed', displayList()); };
  screen.on('display-added', displaysChanged);
  screen.on('display-removed', displaysChanged);
  screen.on('display-metrics-changed', displaysChanged);
}

app.on('before-quit', () => { quitting = true; });

module.exports = {
  setup, attachWindow, requestClose, openPath, showPathFromArgv, menuSections, togglePad, togglePlaylist,
  isCloseAllowed: () => allowClose,
  SHOW_EXT,
};
