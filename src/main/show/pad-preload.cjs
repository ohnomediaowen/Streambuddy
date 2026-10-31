// Bridge for the sound pad window. The show window owns the pads and plays the audio.
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('cuelinePad', {
  send: (msg) => ipcRenderer.send('pad:to-main', msg),
  onMessage: (fn) => ipcRenderer.on('pad:msg', (_e, msg) => fn(msg)),
  openMediaDialog: (opts) => ipcRenderer.invoke('dialog:open-media', opts),
  setOnTop: (on) => ipcRenderer.invoke('pad:set-on-top', on),
  padState: () => ipcRenderer.invoke('pad:state'),
  pathForFile: (file) => { try { return webUtils.getPathForFile(file); } catch { return ''; } },
});
