'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const invoke = (ch, ...args) => ipcRenderer.invoke(ch, ...args);
const on = (ch, fn) => {
  const h = (_e, payload) => fn(payload);
  ipcRenderer.on(ch, h);
  return () => ipcRenderer.removeListener(ch, h);
};

contextBridge.exposeInMainWorld('api', {
  loadState: () => invoke('state:load'),
  saveSettings: (s) => invoke('settings:save', s),
  saveCollection: (c) => invoke('collection:save', c),
  replaceCollection: (c) => invoke('collection:replace', c),
  newCollection: () => invoke('collection:new'),
  exportCollection: () => invoke('collection:export'),
  importNativeCollection: (file) => invoke('collection:importNative', file),

  upsertDestination: (dest, key) => invoke('dest:upsert', { dest, key }),
  deleteDestination: (id) => invoke('dest:delete', id),
  revealKey: (id) => invoke('dest:reveal', id),

  captureSources: () => invoke('capture:sources'),
  setCaptureTarget: (t) => invoke('capture:setTarget', t),
  askMedia: (kind) => invoke('perm:media', kind),
  openScreenSettings: () => invoke('perm:openScreenSettings'),

  openFile: (kind) => invoke('dialog:openFile', { kind }),
  chooseDir: (current) => invoke('dialog:chooseDir', current),
  showItem: (file) => invoke('shell:showItem', file),
  openExternal: (url) => invoke('shell:openExternal', url),

  findObs: () => invoke('obs:find'),
  importObs: (opts) => invoke('obs:import', opts),

  stems: {
    open: (info) => invoke('stems:open', info),
    add: (info) => invoke('stems:add', info),
    chunk: (id, buf) => ipcRenderer.send('stems:chunk', id, buf),
    close: (extra) => invoke('stems:close', extra),
    openInEditor: (folder) => invoke('cueedit:open', folder),
  },
  out: {
    open: (canvas) => invoke('out:open', canvas),
    chunk: (canvas, sessionId, buf) => ipcRenderer.send('out:chunk', canvas, sessionId, buf),
    close: (canvas) => invoke('out:close', canvas),
    streamStart: (canvas, ids) => invoke('out:stream-start', canvas, ids),
    streamStop: (canvas, ids) => invoke('out:stream-stop', canvas, ids),
    recordStart: (canvas) => invoke('out:record-start', canvas),
    recordStop: (canvas) => invoke('out:record-stop', canvas),
    status: () => invoke('out:status'),
  },
  chatResolveYouTube: (input) => invoke('chat:resolveYouTube', input),
  chatAnnounce: (webhook, text) => invoke('chat:announce', webhook, text),
  metrics: () => invoke('app:metrics'),
  gpu: () => invoke('app:gpu'),
  log: (line) => invoke('app:log', line),

  showReady: () => ipcRenderer.send('show:ready'),
  phones: {
    start: (cfg) => invoke('phones:start', cfg),
    stop: () => invoke('phones:stop'),
    info: () => invoke('phones:info'),
    answer: (id, sdp) => invoke('phones:answer', id, sdp),
    command: (id, cmd) => ipcRenderer.send('phones:command', id, cmd),
  },

  titles: {
    status: () => invoke('titles:status'),
    connect: (platform, creds) => invoke('titles:connect', platform, creds),
    cancel: (platform) => invoke('titles:cancel', platform),
    disconnect: (platform) => invoke('titles:disconnect', platform),
    apply: (title, platforms) => invoke('titles:apply', title, platforms),
  },

  browser: {
    create: (opts) => invoke('browser:create', opts),
    refresh: (id) => invoke('browser:refresh', id),
    audio: (id, on2) => invoke('browser:audio', id, on2),
    destroy: (id) => invoke('browser:destroy', id),
  },

  on: {
    status: (fn) => on('out:status', fn),
    encoderExit: (fn) => on('out:encoder-exit', fn),
    recordingSaved: (fn) => on('out:recording-saved', fn),
    browserFrame: (fn) => on('browser:frame', fn),
    browserError: (fn) => on('browser:error', fn),
    menu: (fn) => on('menu', fn),
    phoneOffer: (fn) => on('phones:offer', fn),
    phoneState: (fn) => on('phones:state', fn),
    phoneGone: (fn) => on('phones:gone', fn),
    titlesConnected: (fn) => on('titles:connected', fn),
  },
});

// The show engine (cue list, sound pad, playlists, video output). It runs in the Show tab's frame,
// which reaches this API through its parent window.
contextBridge.exposeInMainWorld('cueline', {
  openShowDialog: () => invoke('dialog:open-show'),
  saveShowDialog: (defaultName) => invoke('dialog:save-show', defaultName),
  openMediaDialog: (opts) => invoke('dialog:open-media', opts),
  chooseFolder: (title) => invoke('dialog:choose-folder', title),
  message: (opts) => invoke('dialog:message', opts),

  readText: (p) => invoke('fs:read-text', p),
  writeText: (p, text) => invoke('fs:write-text', p, text),
  readBinary: (p) => invoke('fs:read-binary', p),
  exists: (paths) => invoke('fs:exists', paths),
  fileSize: (p) => invoke('fs:size', p),
  copyInto: (src, destDir) => invoke('fs:copy-into', src, destDir),

  relativePath: (showPath, file) => invoke('path:relative', showPath, file),
  dirname: (p) => invoke('path:dirname', p),
  joinPath: (...parts) => invoke('path:join', ...parts),
  resolveMedia: (showPath, file, rel) => invoke('path:resolve-media', showPath, file, rel),
  findInFolder: (folder, names) => invoke('media:find-in-folder', folder, names),
  exportPackage: (opts) => invoke('pkg:export', opts),
  importPackage: () => invoke('pkg:import'),

  setTitle: (title, edited, filePath) => invoke('win:set-title', title, edited, filePath),
  addRecent: (p) => invoke('app:add-recent', p),
  info: () => invoke('app:info'),
  initialFile: () => invoke('app:initial-file'),
  closeNow: () => invoke('app:close-now'),
  closeCancelled: () => invoke('app:close-cancelled'),
  nativeEdit: (cmd) => invoke('edit:native', cmd),

  pathForFile: (file) => {
    try { return webUtils.getPathForFile(file); } catch { return ''; }
  },

  videoDisplays: () => invoke('video:displays'),
  videoOpen: (opts) => invoke('video:open', opts),
  videoClose: () => invoke('video:close'),
  videoState: () => invoke('video:state'),
  videoIdentify: () => invoke('video:identify'),
  videoCmd: (cmd) => ipcRenderer.send('video:cmd', cmd),
  onVideoState: (fn) => ipcRenderer.on('video:state', (_e, st) => fn(st)),
  onDisplaysChanged: (fn) => ipcRenderer.on('video:displays-changed', (_e, list) => fn(list)),

  padOpen: () => invoke('pad:open'),
  padClose: () => invoke('pad:close'),
  padToggle: () => invoke('pad:toggle'),
  padState: () => invoke('pad:state'),
  padSend: (msg) => ipcRenderer.send('pad:to-pad', msg),
  onPadMessage: (fn) => ipcRenderer.on('pad:msg', (_e, msg) => fn(msg)),
  onPadState: (fn) => ipcRenderer.on('pad:state', (_e, st) => fn(st)),

  netConfigure: (cfg) => invoke('net:configure', cfg),
  netState: () => invoke('net:state'),
  netSend: (action) => ipcRenderer.send('net:send', action),
  netStatus: (status) => ipcRenderer.send('net:status', status),
  onNetAction: (fn) => ipcRenderer.on('net:action', (_e, a) => fn(a)),
  onNetState: (fn) => ipcRenderer.on('net:state', (_e, st) => fn(st)),

  playlistToggle: () => invoke('playlist:toggle'),
  playlistOpen: () => invoke('playlist:open'),
  playlistState: () => invoke('playlist:state'),
  playlistSend: (msg) => ipcRenderer.send('playlist:to-window', msg),
  onPlaylistMessage: (fn) => ipcRenderer.on('playlist:msg', (_e, msg) => fn(msg)),
  onPlaylistState: (fn) => ipcRenderer.on('playlist:state', (_e, st) => fn(st)),

  remoteConfigure: (cfg) => invoke('remote:configure', cfg),
  remoteInfo: () => invoke('remote:info'),
  firewallStatus: () => invoke('remote:firewall-status'),
  firewallFix: () => invoke('remote:firewall-fix'),
  remoteState: (st) => ipcRenderer.send('remote:state', st),
  remoteFrame: (kind, bytes) => ipcRenderer.send('remote:frame', kind, bytes),
  onRemoteAction: (fn) => ipcRenderer.on('remote:action', (_e, a) => fn(a)),
  onRemoteClients: (fn) => ipcRenderer.on('remote:clients', (_e, n) => fn(n)),
  onRemoteInfo: (fn) => ipcRenderer.on('remote:info', (_e, info) => fn(info)),

  onMenu: (fn) => ipcRenderer.on('show:menu', (_e, cmd, arg) => fn(cmd, arg)),
  onOpenPath: (fn) => ipcRenderer.on('app:open-path', (_e, p) => fn(p)),
  onCloseRequest: (fn) => ipcRenderer.on('app:close-request', () => fn()),
});

