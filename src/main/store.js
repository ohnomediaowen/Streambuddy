'use strict';
// Persistent settings + scene collection, with stream keys encrypted via the
// OS keychain (Electron safeStorage) when available.

const fs = require('fs');
const path = require('path');

const PLATFORM_PRESETS = {
  twitch: { label: 'Twitch', server: 'rtmp://live.twitch.tv/app', canvas: 'horizontal', hint: 'Twitch → Creator Dashboard → Settings → Stream: copy the Primary Stream key.' },
  youtube: { label: 'YouTube', server: 'rtmp://a.rtmp.youtube.com/live2', canvas: 'horizontal', hint: 'YouTube Studio → Go live → Stream: copy the stream key. A vertical stream to YouTube shows up as a Short.' },
  kick: { label: 'Kick', server: '', canvas: 'horizontal', hint: 'Copy the Stream URL from Kick → Settings → Stream URL & Key' },
  facebook: { label: 'Facebook', server: 'rtmps://live-api-s.facebook.com:443/rtmp/', canvas: 'horizontal', hint: 'Facebook → Live Producer → “Streaming software” gives the stream key. Facebook only accepts RTMPS (handled automatically).' },
  tiktok: { label: 'TikTok', server: '', canvas: 'vertical', hint: 'TikTok → LIVE Center (or LIVE Studio) → Stream with a streaming software: copy the Server URL and Stream Key. Requires a TikTok account with LIVE access.' },
  x: { label: 'X (Twitter)', server: '', canvas: 'horizontal', hint: 'Copy the RTMP URL from X Media Studio → Producer' },
  instagram: { label: 'Instagram', server: '', canvas: 'vertical', hint: 'On instagram.com (desktop) → Create → Live video: copy the Stream URL (rtmps://…) and Stream key. Instagram issues a new key for every live session.' },
  custom: { label: 'Custom RTMP', server: '', canvas: 'horizontal' },
};

function defaultSettings(videosDir) {
  return {
    canvases: {
      horizontal: { width: 1920, height: 1080, outWidth: 1920, outHeight: 1080, fps: 30, videoBitrate: 6000 },
      vertical: { width: 1080, height: 1920, outWidth: 1080, outHeight: 1920, fps: 30, videoBitrate: 6000 },
    },
    encoder: 'auto',
    preset: 'veryfast',
    audioBitrate: 160,
    recording: { dir: path.join(videosDir, 'Cue Stream'), format: 'mkv', stems: true, stemFormat: 'wav24', stemRate: 48000, openInEditor: 'ask', cueEditPath: '', canvases: { horizontal: true, vertical: true } },
    destinations: [],
    transition: { type: 'fade', duration: 300 },
    monitorDeviceId: 'default',
    chat: { connections: [], discordWebhook: '', announce: true, announceText: '🔴 I’m live now!', panelOpen: true },
    // Extra places the program mix plays: sound cards or Dante channels, e.g. { deviceId, label, channel: 0 }.
    programOutputs: [],
    phones: { enabled: false, port: 8765, name: '' },
    showBar: true,
  };
}

function defaultCollection() {
  const sceneId = 'scene_' + Date.now().toString(36);
  return {
    version: 1,
    name: 'Untitled',
    sources: { [sceneId]: { id: sceneId, name: 'Scene', type: 'scene', settings: {} } },
    scenes: [{ id: sceneId, name: 'Scene', items: [] }],
    currentSceneId: sceneId,
  };
}

function deepMerge(base, over) {
  if (Array.isArray(base) || typeof base !== 'object' || base === null) return over === undefined ? base : over;
  const out = { ...base };
  for (const k of Object.keys(over || {})) {
    out[k] = (typeof base[k] === 'object' && base[k] && !Array.isArray(base[k])) ? deepMerge(base[k], over[k]) : over[k];
  }
  return out;
}

class Store {
  constructor({ dir, videosDir, safeStorage }) {
    this.dir = dir;
    this.safe = safeStorage;
    this.settingsFile = path.join(dir, 'settings.json');
    this.collectionFile = path.join(dir, 'collection.json');
    fs.mkdirSync(dir, { recursive: true });
    this.settings = deepMerge(defaultSettings(videosDir), this._read(this.settingsFile) || {});
    this.collection = this._read(this.collectionFile) || defaultCollection();
    this._timers = {};
  }

  _read(file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; }
  }

  _writeSoon(which) {
    clearTimeout(this._timers[which]);
    this._timers[which] = setTimeout(() => this.flush(which), 400);
  }

  flush(which) {
    const write = (file, data) => {
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
      fs.renameSync(tmp, file);
    };
    if (!which || which === 'settings') write(this.settingsFile, this.settings);
    if (!which || which === 'collection') write(this.collectionFile, this.collection);
  }

  // destinations as the renderer sees them (no keys)
  publicSettings() {
    const s = JSON.parse(JSON.stringify(this.settings));
    s.destinations = s.destinations.map(({ keyEnc, keyPlain, ...d }) => ({ ...d, hasKey: !!(keyEnc || keyPlain) }));
    return s;
  }

  saveSettings(next) {
    const keep = new Map(this.settings.destinations.map((d) => [d.id, d]));
    const { destinations, ...rest } = next;
    this.settings = deepMerge(this.settings, rest);
    if (Array.isArray(destinations)) {
      // allow re-ordering / toggling but never overwrite keys from the renderer
      this.settings.destinations = destinations.filter((d) => keep.has(d.id)).map((d) => {
        const old = keep.get(d.id);
        const { hasKey, ...pub } = d;
        return { ...old, ...pub, keyEnc: old.keyEnc, keyPlain: old.keyPlain };
      });
    }
    this._writeSoon('settings');
    return this.publicSettings();
  }

  upsertDestination(dest, key) {
    const list = this.settings.destinations;
    let d = list.find((x) => x.id === dest.id);
    if (!d) { d = { id: dest.id || ('dest_' + Date.now().toString(36)), enabled: true }; list.push(d); }
    for (const k of ['name', 'platform', 'server', 'canvas', 'enabled']) if (dest[k] !== undefined) d[k] = dest[k];
    if (typeof key === 'string') {
      delete d.keyEnc; delete d.keyPlain;
      if (key) {
        if (this.safe && this.safe.isEncryptionAvailable()) d.keyEnc = this.safe.encryptString(key).toString('base64');
        else d.keyPlain = Buffer.from(key, 'utf8').toString('base64');
      }
    }
    this._writeSoon('settings');
    return this.publicSettings();
  }

  deleteDestination(id) {
    this.settings.destinations = this.settings.destinations.filter((d) => d.id !== id);
    this._writeSoon('settings');
    return this.publicSettings();
  }

  // Stream keys that can't be decrypted here (copied from Stream Buddy on another keychain) are dropped,
  // so the destination asks for its key again instead of failing when you go live.
  dropUnreadableKeys() {
    let changed = false;
    for (const d of this.settings.destinations) {
      if (!d.keyEnc) continue;
      try { this.safe.decryptString(Buffer.from(d.keyEnc, 'base64')); } catch (e) { delete d.keyEnc; changed = true; }
    }
    if (changed) this._writeSoon('settings');
    return changed;
  }

  getKey(id) {
    const d = this.settings.destinations.find((x) => x.id === id);
    if (!d) return '';
    try {
      if (d.keyEnc) return this.safe.decryptString(Buffer.from(d.keyEnc, 'base64'));
      if (d.keyPlain) return Buffer.from(d.keyPlain, 'base64').toString('utf8');
    } catch (e) { return ''; }
    return '';
  }

  saveCollection(c) {
    this.collection = c;
    this._writeSoon('collection');
  }

  backupCollection() {
    try {
      const f = path.join(this.dir, `collection-backup-${Date.now()}.json`);
      fs.writeFileSync(f, JSON.stringify(this.collection, null, 2));
      return f;
    } catch (e) { return null; }
  }
}

module.exports = { Store, PLATFORM_PRESETS, defaultCollection, defaultSettings };
