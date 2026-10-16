'use strict';
// Browser sources (alerts, chat widgets, overlays) rendered in hidden
// offscreen windows. Frames are sent to the studio window only when the page
// repaints, so a mostly-idle alert box costs almost nothing.

const { BrowserWindow } = require('electron');

const DEFAULT_CSS = 'body { background-color: rgba(0, 0, 0, 0) !important; margin: 0px auto; overflow: hidden; }';

class BrowserSources {
  constructor(getTarget) {
    this.getTarget = getTarget; // () => webContents of the studio window
    this.map = new Map();
  }

  create({ id, url, width, height, css, fps, audio }) {
    this.destroy(id);
    const w = Math.max(16, Math.min(4096, width | 0 || 800));
    const h = Math.max(16, Math.min(4096, height | 0 || 600));
    const win = new BrowserWindow({
      show: false, width: w, height: h, useContentSize: true, frame: false, transparent: true,
      backgroundColor: '#00000000', skipTaskbar: true,
      webPreferences: { offscreen: true, backgroundThrottling: false, sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    const entry = { id, win, w, h, css: css || '', pending: null, sending: false };
    this.map.set(id, entry);
    win.webContents.setAudioMuted(!audio);
    win.webContents.setFrameRate(Math.max(1, Math.min(60, fps || 30)));
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('did-finish-load', () => {
      win.webContents.insertCSS(DEFAULT_CSS + '\n' + entry.css).catch(() => {});
    });
    win.webContents.on('paint', (_e, _dirty, image) => {
      const target = this.getTarget();
      if (!target || target.isDestroyed()) return;
      const size = image.getSize();
      if (!size.width || !size.height) return;
      target.send('browser:frame', { id, width: size.width, height: size.height, data: image.toBitmap() });
    });
    win.webContents.on('did-fail-load', (_e, code, desc, failedUrl) => {
      const target = this.getTarget();
      if (target && !target.isDestroyed()) target.send('browser:error', { id, message: `${desc} (${code})`, url: failedUrl });
    });
    if (url) win.loadURL(url).catch(() => {});
    return true;
  }

  refresh(id) {
    const e = this.map.get(id);
    if (e) e.win.webContents.reloadIgnoringCache();
  }

  setAudio(id, on) {
    const e = this.map.get(id);
    if (e) e.win.webContents.setAudioMuted(!on);
  }

  destroy(id) {
    const e = this.map.get(id);
    if (!e) return;
    this.map.delete(id);
    if (!e.win.isDestroyed()) e.win.destroy();
  }

  destroyAll() { for (const id of [...this.map.keys()]) this.destroy(id); }
}

module.exports = { BrowserSources };
