'use strict';
// Hub: knows every camera source (phones + webcams), which of the numbered slots
// (Camera 1..N) each one occupies, and fans frames out to whoever is watching.

const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const DEFAULT_CONFIG = Object.freeze({
  rotation: 0,        // 0 | 90 | 180 | 270 (clockwise)
  mirror: false,      // flip left-right (applied to the final image)
  flip: false,        // flip top-bottom (applied to the final image)
  maxLongEdge: 1280,  // longest side of the streamed image, px
  fps: 30,
  quality: 0.7,       // JPEG quality 0.3 - 0.95
  facing: 'environment', // phones: 'user' (front) | 'environment' (back)
  mode: 'webrtc',     // 'webrtc' (low latency, played by the viewer page) | 'mjpeg' (raw JPEG stream)
});

function clamp(v, lo, hi, fallback) {
  v = Number(v);
  return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback;
}

function cleanConfig(patch, base) {
  const out = { ...base };
  if (patch.rotation !== undefined) {
    const r = ((Math.round(Number(patch.rotation) / 90) * 90) % 360 + 360) % 360;
    out.rotation = r;
  }
  if (patch.mirror !== undefined) out.mirror = !!patch.mirror;
  if (patch.flip !== undefined) out.flip = !!patch.flip;
  if (patch.maxLongEdge !== undefined) out.maxLongEdge = Math.round(clamp(patch.maxLongEdge, 320, 3840, base.maxLongEdge));
  if (patch.fps !== undefined) out.fps = Math.round(clamp(patch.fps, 5, 60, base.fps));
  if (patch.quality !== undefined) out.quality = Math.round(clamp(patch.quality, 0.3, 0.95, base.quality) * 100) / 100;
  if (patch.facing !== undefined && (patch.facing === 'user' || patch.facing === 'environment')) out.facing = patch.facing;
  if (patch.mode !== undefined && (patch.mode === 'webrtc' || patch.mode === 'mjpeg')) out.mode = patch.mode;
  return out;
}

// Read width/height from a JPEG's SOF marker.
function jpegSize(buf) {
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) { i++; continue; }
    const m = buf[i + 1];
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
    const l = buf.readUInt16BE(i + 2);
    if ((m >= 0xc0 && m <= 0xcf) && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
    }
    i += 2 + l;
  }
  return null;
}

class Hub extends EventEmitter {
  constructor({ dataDir, slotCount = 8 } = {}) {
    super();
    this.slotCount = slotCount;
    this.file = dataDir ? path.join(dataDir, 'state.json') : null;
    this.devices = new Map();
    this.slots = new Array(slotCount).fill(null);
    this.slotSubs = Array.from({ length: slotCount }, () => new Set());
    this.devSubs = new Map();
    this._notifyT = null;
    this._saveT = null;
    this._load();
    this._statT = setInterval(() => this._tick(), 1000);
    this._statT.unref();
  }

  // ---- persistence ----
  _load() {
    if (!this.file) return;
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const [id, d] of Object.entries(j.devices || {})) {
        this.devices.set(id, this._blank(id, d.name, d.kind, cleanConfig(d.config || {}, DEFAULT_CONFIG), !!d.nameLocked));
      }
      (j.slots || []).slice(0, this.slotCount).forEach((id, i) => {
        if (id && this.devices.has(id) && !this.slots.includes(id)) this.slots[i] = id;
      });
    } catch { /* first run */ }
  }

  _save() {
    if (!this.file) return;
    clearTimeout(this._saveT);
    this._saveT = setTimeout(() => {
      const devices = {};
      for (const d of this.devices.values()) {
        devices[d.id] = { name: d.name, kind: d.kind, config: d.config, nameLocked: d.nameLocked };
      }
      try {
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        fs.writeFileSync(this.file, JSON.stringify({ devices, slots: this.slots }, null, 2));
      } catch { /* non-fatal */ }
    }, 400);
    this._saveT.unref();
  }

  _blank(id, name, kind, config, nameLocked = false) {
    return {
      id, name: name || id, kind: kind || 'phone', config, nameLocked,
      conn: null, lastSeen: 0, lastFrame: null, lastFrameAt: 0,
      w: 0, h: 0, frames: 0, bytes: 0, fps: 0, kbps: 0, rtc: null,
    };
  }

  _changed() {
    if (this._notifyT) return;
    this._notifyT = setTimeout(() => { this._notifyT = null; this.emit('state', this.state()); }, 20);
  }

  // ---- producers ----
  connectProducer(conn, hello) {
    const id = String(hello.id || '').replace(/[^\w-]/g, '').slice(0, 48);
    if (!id) { conn.close(1008); return null; }
    let d = this.devices.get(id);
    if (!d) {
      d = this._blank(id, String(hello.name || '').slice(0, 40), hello.kind === 'webcam' ? 'webcam' : 'phone', { ...DEFAULT_CONFIG });
      if (d.kind === 'webcam') d.config.facing = 'user';
      this.devices.set(id, d);
    }
    if (hello.name && !d.nameLocked) d.name = String(hello.name).slice(0, 40);
    if (d.conn && d.conn !== conn) { try { d.conn.close(4000); } catch { /* ignore */ } }
    d.conn = conn;
    d.lastSeen = Date.now();
    if (!this.slots.includes(id)) {
      const free = this.slots.indexOf(null);
      if (free !== -1) this.slots[free] = id;
    }
    this._sendProducerInfo(d);
    this._save();
    this._changed();
    return d;
  }

  _sendProducerInfo(d) {
    if (!d.conn || !d.conn.open) return;
    const s = this.slots.indexOf(d.id);
    d.conn.send(JSON.stringify({ t: 'config', config: d.config, slot: s === -1 ? null : s + 1, name: d.name }));
  }

  disconnectProducer(d, conn) {
    if (d.conn === conn) {
      d.conn = null;
      d.fps = 0; d.kbps = 0;
      this._changed();
    }
  }

  frame(d, buf) {
    const now = Date.now();
    d.lastFrame = buf; d.lastFrameAt = now; d.lastSeen = now;
    d.frames++; d.bytes += buf.length;
    if (d.frames === 1 || d.frames % 30 === 0) {
      const sz = jpegSize(buf);
      if (sz && (sz.w !== d.w || sz.h !== d.h)) { d.w = sz.w; d.h = sz.h; this._changed(); }
    }
    const s = this.slots.indexOf(d.id);
    if (s !== -1) for (const fn of this.slotSubs[s]) fn(buf);
    const subs = this.devSubs.get(d.id);
    if (subs) for (const fn of subs) fn(buf);
  }

  // ---- subscriptions (MJPEG clients) ----
  subscribeSlot(n, fn) {
    this.slotSubs[n].add(fn);
    return () => this.slotSubs[n].delete(fn);
  }

  subscribeDevice(id, fn) {
    if (!this.devSubs.has(id)) this.devSubs.set(id, new Set());
    this.devSubs.get(id).add(fn);
    return () => this.devSubs.get(id)?.delete(fn);
  }

  slotDevice(n) { const id = this.slots[n]; return id ? this.devices.get(id) : null; }

  slotLive(n, maxAgeMs = 1500) {
    const d = this.slotDevice(n);
    return !!(d && d.lastFrame && Date.now() - d.lastFrameAt < maxAgeMs);
  }

  // ---- control actions ----
  setConfig(id, patch) {
    const d = this.devices.get(id);
    if (!d) return false;
    d.config = cleanConfig(patch || {}, d.config);
    this._sendProducerInfo(d);
    this._save(); this._changed();
    return true;
  }

  assign(slot, id) {
    if (slot < 0 || slot >= this.slotCount) return false;
    if (id !== null && !this.devices.has(id)) return false;
    if (id === null) { this.slots[slot] = null; }
    else {
      const old = this.slots.indexOf(id);
      const displaced = this.slots[slot];
      this.slots[slot] = id;
      if (old !== -1 && old !== slot) this.slots[old] = displaced; // swap
    }
    this._afterSlotChange();
    return true;
  }

  swap(a, b) {
    if (![a, b].every((n) => Number.isInteger(n) && n >= 0 && n < this.slotCount)) return false;
    [this.slots[a], this.slots[b]] = [this.slots[b], this.slots[a]];
    this._afterSlotChange();
    return true;
  }

  move(slot, dir) {
    return this.swap(slot, slot + (dir < 0 ? -1 : 1));
  }

  _afterSlotChange() {
    for (const d of this.devices.values()) this._sendProducerInfo(d);
    this._save(); this._changed();
  }

  rename(id, name) {
    const d = this.devices.get(id);
    if (!d) return false;
    d.name = String(name || '').trim().slice(0, 40) || d.id;
    d.nameLocked = true;
    this._sendProducerInfo(d);
    this._save(); this._changed();
    return true;
  }

  forget(id) {
    const d = this.devices.get(id);
    if (!d || (d.conn && d.conn.open)) return false;
    this.devices.delete(id);
    this.slots = this.slots.map((s) => (s === id ? null : s));
    this._save(); this._changed();
    return true;
  }

  // WebRTC producers report what they really send (the JPEG stream is only a thumbnail in that mode).
  setRtcStats(d, m) {
    d.rtc = { connecting: Number(m.connecting) || 0, trouble: (Number(m.stuck) || 0) + (Number(m.failed) || 0), fps: Number(m.fps) || 0, kbps: Number(m.kbps) || 0, w: Number(m.w) || 0, h: Number(m.h) || 0, viewers: Number(m.viewers) || 0, at: Date.now() };
  }

  _live(d, now = Date.now()) {
    const r = d.rtc && now - d.rtc.at < 3000 && d.config.mode === 'webrtc' ? d.rtc : null;
    if (r && r.viewers > 0) return { fps: r.fps, kbps: r.kbps, w: r.w || d.w, h: r.h || d.h, viewers: r.viewers, connecting: r.connecting, trouble: r.trouble };
    return { fps: d.fps, kbps: d.kbps, w: d.w, h: d.h, viewers: r ? r.viewers : 0, connecting: r ? r.connecting : 0, trouble: r ? r.trouble : 0 };
  }

  // ---- reporting ----
  _tick() {
    const now = Date.now();
    const stats = [];
    for (const d of this.devices.values()) {
      d.fps = d.frames; d.kbps = Math.round((d.bytes * 8) / 1000);
      d.frames = 0; d.bytes = 0;
      if (d.conn && d.conn.open && now - d.conn.lastRx > 20000) { try { d.conn.close(4001); } catch { /* ignore */ } }
      if (d.conn || d.fps) { const l = this._live(d, now); stats.push({ id: d.id, fps: l.fps, kbps: l.kbps, w: l.w, h: l.h, viewers: l.viewers, connecting: l.connecting, trouble: l.trouble }); }
    }
    this.emit('stats', stats);
    this.emit('tick', now);
  }

  state() {
    const list = [...this.devices.values()].map((d) => {
      const l = this._live(d);
      return {
        id: d.id, name: d.name, kind: d.kind, online: !!(d.conn && d.conn.open),
        slot: this.slots.indexOf(d.id) === -1 ? null : this.slots.indexOf(d.id) + 1,
        config: d.config, w: l.w, h: l.h, fps: l.fps, kbps: l.kbps, viewers: l.viewers, connecting: l.connecting, trouble: l.trouble,
      };
    });
    list.sort((a, b) => (b.online - a.online) || a.name.localeCompare(b.name));
    return { slotCount: this.slotCount, slots: this.slots.slice(), devices: list };
  }

  close() {
    clearInterval(this._statT);
    clearTimeout(this._saveT);
    clearTimeout(this._notifyT);
    if (this.file) {
      const devices = {};
      for (const d of this.devices.values()) devices[d.id] = { name: d.name, kind: d.kind, config: d.config, nameLocked: d.nameLocked };
      try {
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        fs.writeFileSync(this.file, JSON.stringify({ devices, slots: this.slots }, null, 2));
      } catch { /* ignore */ }
    }
  }
}

module.exports = { Hub, DEFAULT_CONFIG, cleanConfig, jpegSize };
