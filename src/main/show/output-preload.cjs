// Bridge for the video output window.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('cuelineOutput', {
  onCommand: (fn) => ipcRenderer.on('output:cmd', (_e, cmd) => fn(cmd)),
  ready: () => ipcRenderer.send('output:ready'),
  keyPressed: () => ipcRenderer.send('output:key'),
});
