// Bridge for the playlist window. The show window owns the playlists and plays the audio.
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('cuelinePlaylist', {
  send: (msg) => ipcRenderer.send('playlist:to-main', msg),
  onMessage: (fn) => ipcRenderer.on('playlist:msg', (_e, msg) => fn(msg)),
  openMediaDialog: (opts) => ipcRenderer.invoke('dialog:open-media', opts),
  setOnTop: (on) => ipcRenderer.invoke('playlist:set-on-top', on),
  state: () => ipcRenderer.invoke('playlist:state'),
  pathForFile: (file) => { try { return webUtils.getPathForFile(file); } catch { return ''; } },
});
