'use strict';
const { contextBridge, ipcRenderer } = require('electron');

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
  log: (line) => invoke('app:log', line),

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
  },
});
