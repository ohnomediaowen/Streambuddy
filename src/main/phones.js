'use strict';
// Phone cameras over the local network.
//
// The phone opens https://<this computer>:<port>/?k=<join key> in Safari or Chrome (the studio
// shows it as a QR code). The page sends its camera with WebRTC: it posts an offer here, the
// studio window answers it, and the video then flows straight from the phone to the studio.
// A small event stream back to the phone carries the tally light (on air or not).
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { createSelfSignedCert } = require('./selfcert');

const PAGE_DIR = path.join(__dirname, '..', 'phone');
const STATIC = {
  '/': ['phone.html', 'text/html; charset=utf-8'],
  '/phone.js': ['phone.js', 'text/javascript; charset=utf-8'],
  '/phone.css': ['phone.css', 'text/css; charset=utf-8'],
  '/icon.png': ['icon.png', 'image/png'],
};
const ANSWER_TIMEOUT = 15000;

function lanAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      // Skip link-local and common virtual adapters; they are never what a phone can reach.
      if (a.address.startsWith('169.254.')) continue;
      out.push({ name, address: a.address, virtual: /vmware|virtualbox|vEthernet|docker|utun|awdl|llw|bridge|tailscale|zerotier/i.test(name) });
    }
  }
  return out.sort((a, b) => Number(a.virtual) - Number(b.virtual));
}

class PhoneCams {
  constructor({ dir, log = () => {}, send = () => {} }) {
    this.dir = dir;
    this.log = log;
    this.send = send; // (channel, payload) to the studio window
    this.server = null;
    this.cfg = { port: 8765 };
    this.error = null;
    this.phones = new Map(); // id -> { id, name, model, lastSeen, events: Set<res>, connected }
    this.pending = new Map(); // phone id -> { resolve, reject, timer }
    this.keyFile = path.join(dir, 'phone-access.json');
    this.access = this._loadAccess();
  }

  _loadAccess() {
    try {
      const a = JSON.parse(fs.readFileSync(this.keyFile, 'utf8'));
      if (a && a.key && a.cert && a.privateKey) return a;
    } catch (e) { /* first run */ }
    return { key: crypto.randomBytes(9).toString('base64url'), cert: null, privateKey: null, names: [] };
  }

  _saveAccess() {
    try { fs.writeFileSync(this.keyFile, JSON.stringify(this.access, null, 2), { mode: 0o600 }); } catch (e) { this.log('phone access file: ' + e.message); }
  }

  // A certificate covering this computer's current addresses (made again when they change).
  _tls() {
    const names = ['localhost', '127.0.0.1', `${os.hostname().replace(/\.local$/i, '')}.local`, ...lanAddresses().map((a) => a.address)];
    const a = this.access;
    const expired = !a.notAfter || new Date(a.notAfter).getTime() - Date.now() < 7 * 86400000;
    const covered = a.cert && names.every((n) => (a.names || []).includes(n));
    if (!a.cert || !a.privateKey || expired || !covered) {
      const c = createSelfSignedCert({ commonName: 'Cue Stream phone camera', names: [...new Set([...(a.names || []), ...names])].slice(-24) });
      Object.assign(a, { cert: c.cert, privateKey: c.key, names: c.names, notAfter: c.notAfter });
      this._saveAccess();
    }
    return { cert: a.cert, key: a.privateKey };
  }

  info() {
    const port = this.server ? this.server.address().port : this.cfg.port;
    const addrs = lanAddresses();
    return {
      running: !!this.server,
      error: this.error,
      port,
      key: this.access.key,
      urls: addrs.map((a) => ({ name: a.name, virtual: a.virtual, url: `https://${a.address}:${port}/?k=${this.access.key}` })),
      phones: this.list(),
    };
  }

  list() {
    return [...this.phones.values()].map((p) => ({ id: p.id, name: p.name, model: p.model, connected: p.events.size > 0, live: !!p.live, lastSeen: p.lastSeen }));
  }

  _notify() { this.send('phones:state', this.info()); }

  start(cfg = {}) {
    this.stop();
    this.error = null;
    this.cfg = { ...this.cfg, ...cfg, port: Math.min(65535, Math.max(1024, Number(cfg.port) || this.cfg.port || 8765)) };
    if (cfg.newKey) { this.access.key = crypto.randomBytes(9).toString('base64url'); this._saveAccess(); }
    return new Promise((resolve) => {
      let server;
      try {
        server = https.createServer(this._tls(), (req, res) => this._onRequest(req, res).catch((e) => {
          this.log('phone request failed: ' + e.message);
          try { res.writeHead(500); res.end(); } catch (x) { /* gone */ }
        }));
      } catch (e) {
        this.error = e.message;
        resolve(this.info());
        return;
      }
      server.on('error', (e) => {
        this.error = e.code === 'EADDRINUSE' ? `Port ${this.cfg.port} is already in use. Choose another port.` : e.message;
        this.log('phone server: ' + this.error);
        if (this.server === server) this.server = null;
        resolve(this.info());
        this._notify();
      });
      // Phones on Wi-Fi may stay connected for hours.
      server.keepAliveTimeout = 65000;
      server.headersTimeout = 70000;
      server.requestTimeout = 0;
      server.listen(this.cfg.port, '0.0.0.0', () => {
        this.server = server;
        this.log(`phone cameras listening on port ${this.cfg.port}`);
        resolve(this.info());
        this._notify();
      });
    });
  }

  stop() {
    for (const p of this.phones.values()) for (const res of p.events) { try { res.end(); } catch (e) { /* gone */ } }
    for (const p of this.phones.values()) p.events.clear();
    for (const [, w] of this.pending) { clearTimeout(w.timer); w.reject(new Error('stopped')); }
    this.pending.clear();
    if (this.server) { try { this.server.close(); this.server.closeAllConnections?.(); } catch (e) { /* closed */ } }
    this.server = null;
    this._notify();
    return this.info();
  }

  detachAll() {
    for (const [, w] of this.pending) { clearTimeout(w.timer); w.reject(new Error('The studio window closed')); }
    this.pending.clear();
  }

  // The studio's answer to a phone's offer.
  answer(id, sdp) {
    const w = this.pending.get(id);
    if (!w) return false;
    clearTimeout(w.timer);
    this.pending.delete(id);
    if (sdp && sdp.error) w.reject(new Error(sdp.error)); else w.resolve(sdp);
    return true;
  }

  // Studio -> phone: { type: 'tally', live: true } and similar.
  command(id, cmd) {
    const p = this.phones.get(id);
    if (!p) return;
    if (cmd && cmd.type === 'tally') {
      if (p.live === !!cmd.live) return;
      p.live = !!cmd.live;
    }
    const line = `event: cmd\ndata: ${JSON.stringify(cmd)}\n\n`;
    for (const res of p.events) { try { res.write(line); } catch (e) { /* gone */ } }
  }

  _phone(id, name, model) {
    let p = this.phones.get(id);
    if (!p) { p = { id, name: name || 'Phone', model: model || '', events: new Set(), lastSeen: Date.now(), live: false }; this.phones.set(id, p); }
    if (name) p.name = String(name).slice(0, 40);
    if (model) p.model = String(model).slice(0, 60);
    p.lastSeen = Date.now();
    return p;
  }

  async _onRequest(req, res) {
    const url = new URL(req.url, 'https://phone.local');
    const pathname = url.pathname;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.method === 'GET' && STATIC[pathname]) {
      const [file, type] = STATIC[pathname];
      let data;
      try { data = fs.readFileSync(path.join(PAGE_DIR, file)); } catch (e) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Type': type, 'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob: mediastream:; connect-src 'self'; style-src 'self' 'unsafe-inline'" });
      res.end(data);
      return;
    }
    if (!pathname.startsWith('/api/')) { res.writeHead(404); res.end(); return; }
    const key = url.searchParams.get('k') || req.headers['x-cs-key'];
    if (key !== this.access.key) { this._json(res, 403, { error: 'This link is out of date. Scan the QR code in Cue Stream again.' }); return; }
    const id = String(url.searchParams.get('id') || req.headers['x-cs-phone'] || '').slice(0, 64);
    if (!/^[\w-]{6,64}$/.test(id)) { this._json(res, 400, { error: 'bad phone id' }); return; }

    if (req.method === 'GET' && pathname === '/api/events') {
      const p = this._phone(id, url.searchParams.get('name'), url.searchParams.get('model'));
      res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
      res.write(`retry: 2000\nevent: cmd\ndata: ${JSON.stringify({ type: 'tally', live: !!p.live })}\n\n`);
      p.events.add(res);
      const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch (e) { /* gone */ } }, 15000);
      req.on('close', () => {
        clearInterval(ping);
        p.events.delete(res);
        if (!p.events.size) { this.send('phones:gone', { id }); this._notify(); }
      });
      this._notify();
      return;
    }

    if (req.method === 'POST' && pathname === '/api/offer') {
      const body = await this._body(req);
      if (!body || typeof body.sdp !== 'string' || body.sdp.length > 200000) { this._json(res, 400, { error: 'bad offer' }); return; }
      const p = this._phone(id, body.name, body.model);
      const prev = this.pending.get(id);
      if (prev) { clearTimeout(prev.timer); prev.reject(new Error('replaced')); }
      const answer = new Promise((resolve, reject) => {
        const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('Cue Stream did not answer. Is it open?')); }, ANSWER_TIMEOUT);
        this.pending.set(id, { resolve, reject, timer });
      });
      this.send('phones:offer', { id, name: p.name, model: p.model, sdp: body.sdp, width: body.width, height: body.height });
      this._notify();
      try {
        const sdp = await answer;
        this._json(res, 200, { sdp });
      } catch (e) {
        this._json(res, e.message === 'replaced' ? 409 : 503, { error: e.message });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/hello') {
      const body = await this._body(req);
      this._phone(id, body && body.name, body && body.model);
      this._notify();
      this._json(res, 200, { ok: true, app: 'Cue Stream' });
      return;
    }

    res.writeHead(404);
    res.end();
  }

  _json(res, code, body) {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  _body(req) {
    return new Promise((resolve) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => { size += c.length; if (size > 400000) { req.destroy(); resolve(null); } else chunks.push(c); });
      req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { resolve(null); } });
      req.on('error', () => resolve(null));
    });
  }
}

module.exports = { PhoneCams, lanAddresses };
