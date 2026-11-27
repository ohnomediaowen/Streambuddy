'use strict';
// CueCam relay: phones and webcams push JPEG frames in, OBS / Cue Stream pull MJPEG out.
//   http://HOST:HTTP_PORT/cam/1.mjpg   -> whatever is in Camera 1 right now
//   https://HOST:HTTPS_PORT/phone      -> page an iPhone opens to become a camera

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');

const { attach } = require('./ws');
const { Hub } = require('./hub');
const certs = require('./cert');
const qr = require('./qr');

const BOUNDARY = 'cuecamframe';
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.jpg': 'image/jpeg', '.png': 'image/png',
  '.svg': 'image/svg+xml', '.json': 'application/json', '.ico': 'image/x-icon',
};

function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) {
      if (i.family === 'IPv4' && !i.internal) out.push(i.address);
    }
  }
  // private ranges first
  const rank = (ip) => (/^(192\.168|10\.|172\.(1[6-9]|2\d|3[01]))/.test(ip) ? 0 : 1);
  return out.sort((a, b) => rank(a) - rank(b));
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { server.off('error', reject); resolve(server.address().port); });
  });
}

// Phones (Safari) often offer WebRTC candidates under a private "xxxx.local" mDNS name. Chrome can resolve
// those, but Cue Stream's Electron window and many Windows setups can't, so the connection never
// completes. The relay knows the phone's real LAN address (its WebSocket peer), so it swaps the name for it.
function unmdns(c, ip) {
  if (!c || !ip) return c;
  const addr = String(ip).replace(/^::ffff:/, '');
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(addr) || addr.startsWith('127.')) return c;
  const fix = (line) => String(line).replace(/(candidate:\S+ \d+ \w+ \d+ )[0-9a-f-]+\.local( \d+ typ host)/i, `$1${addr}$2`);
  if (typeof c === 'string') return fix(c);
  if (typeof c.candidate === 'string') return { ...c, candidate: fix(c.candidate) };
  return c;
}
function unmdnsSdp(sdp, ip) {
  if (!sdp || typeof sdp.sdp !== 'string') return sdp;
  return { ...sdp, sdp: sdp.sdp.split('\r\n').map((l) => (l.startsWith('a=candidate:') ? 'a=' + unmdns(l.slice(2), ip) : l)).join('\r\n') };
}

async function start(opts = {}) {
  const publicDir = opts.publicDir || path.join(__dirname, '..', 'public');
  const dataDir = opts.dataDir || path.join(os.homedir(), '.cuecam');
  const host = opts.host || '0.0.0.0';
  const slotCount = opts.slotCount || 8;
  const hub = new Hub({ dataDir, slotCount });

  const ips = lanAddresses();
  const tls = certs.ensure(dataDir, ['localhost', os.hostname()], [...ips, '127.0.0.1']);

  // "No signal" placeholders (sent to OBS when a slot is empty so sources never drop)
  const placeholders = [];
  for (let i = 0; i < slotCount; i++) {
    try { placeholders[i] = fs.readFileSync(path.join(publicDir, 'nosignal', `${i + 1}.jpg`)); } catch { placeholders[i] = null; }
  }

  let ports = { http: 0, https: 0 };

  // ---- request handling ----
  const send = (res, code, body, type = 'application/json', extra = {}) => {
    res.writeHead(code, { 'Content-Type': type, 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store', ...extra });
    res.end(body);
  };
  const json = (res, code, obj) => send(res, code, JSON.stringify(obj));

  function mjpeg(req, res, subscribe, initial) {
    res.writeHead(200, {
      'Content-Type': `multipart/x-mixed-replace; boundary=${BOUNDARY}`,
      'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
      Pragma: 'no-cache', Connection: 'close', 'Access-Control-Allow-Origin': '*',
    });
    req.socket.setNoDelay(true);
    const write = (buf) => {
      if (!buf || res.writableNeedDrain || res.destroyed) return; // slow client: drop frame
      res.cork();
      res.write(`--${BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${buf.length}\r\n\r\n`);
      res.write(buf);
      res.write('\r\n');
      process.nextTick(() => res.uncork());
    };
    write(initial);
    const unsub = subscribe(write);
    const done = () => unsub();
    req.on('close', done); res.on('close', done); res.on('error', done);
  }

  function serveStatic(req, res, rel) {
    const file = path.normalize(path.join(publicDir, rel));
    if (!file.startsWith(publicDir)) return send(res, 403, 'forbidden', 'text/plain');
    fs.stat(file, (err, st) => {
      if (err || !st.isFile()) return send(res, 404, 'not found', 'text/plain');
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
        'Cache-Control': 'no-cache', 'Access-Control-Allow-Origin': '*',
      });
      fs.createReadStream(file).pipe(res);
    });
  }

  function readBody(req) {
    return new Promise((resolve) => {
      let s = '';
      req.on('data', (c) => { s += c; if (s.length > 65536) req.destroy(); });
      req.on('end', () => { try { resolve(JSON.parse(s || '{}')); } catch { resolve({}); } });
    });
  }

  function info(reqHost) {
    const addrs = lanAddresses();
    return {
      httpPort: ports.http, httpsPort: ports.https,
      lan: addrs.map((ip) => ({
        ip,
        phone: `https://${ip}:${ports.https}/phone`,
        cams: Array.from({ length: slotCount }, (_, i) => `http://${ip}:${ports.http}/cam/${i + 1}.mjpg`),
      })),
      local: Array.from({ length: slotCount }, (_, i) => ({
        slot: i + 1,
        viewer: `http://127.0.0.1:${ports.http}/cam/${i + 1}`,
        mjpeg: `http://127.0.0.1:${ports.http}/cam/${i + 1}.mjpg`,
        jpg: `http://127.0.0.1:${ports.http}/cam/${i + 1}.jpg`,
      })),
      hostname: os.hostname(),
    };
  }

  async function onRequest(req, res, secure) {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    if (req.method === 'OPTIONS') {
      return send(res, 204, '', 'text/plain', { 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
    }

    let m;
    if ((m = /^\/cam\/(\d+)(\.mjpg|\.jpg)?$/.exec(p))) {
      const n = parseInt(m[1], 10) - 1;
      if (n < 0 || n >= slotCount) return send(res, 404, 'no such camera slot', 'text/plain');
      if (!m[2]) return serveStatic(req, res, 'viewer.html');
      const current = () => {
        const d = hub.slotDevice(n);
        return d && d.lastFrame && hub.slotLive(n, 5000) ? d.lastFrame : placeholders[n];
      };
      if (m[2] === '.jpg') return send(res, 200, current() || Buffer.alloc(0), 'image/jpeg');
      return mjpeg(req, res, (fn) => hub.subscribeSlot(n, fn), current());
    }
    if ((m = /^\/dev\/([\w-]+)(\.mjpg|\.jpg)$/.exec(p))) {
      const d = hub.devices.get(m[1]);
      if (!d) return send(res, 404, 'unknown source', 'text/plain');
      if (m[2] === '.jpg') return send(res, 200, d.lastFrame || Buffer.alloc(0), 'image/jpeg');
      return mjpeg(req, res, (fn) => hub.subscribeDevice(d.id, fn), d.lastFrame);
    }

    if (p === '/phone' || p === '/phone/') {
      if (!secure) {
        const hostOnly = (req.headers.host || 'localhost').replace(/:\d+$/, '');
        res.writeHead(302, { Location: `https://${hostOnly}:${ports.https}/phone` });
        return res.end();
      }
      return serveStatic(req, res, 'phone.html');
    }
    if (p === '/cert.cer') return send(res, 200, tls.der, 'application/x-x509-ca-cert', { 'Content-Disposition': 'attachment; filename="CueCam.cer"' });

    if (p === '/api/state') return json(res, 200, { ...hub.state(), ...info(req.headers.host) });
    if (p === '/api/qr.svg') {
      const text = (url.searchParams.get('text') || '').slice(0, 200);
      try { return send(res, 200, qr.toSvg(text), 'image/svg+xml'); } catch { return send(res, 400, 'cannot encode', 'text/plain'); }
    }
    if (req.method === 'POST' && p.startsWith('/api/')) {
      const b = await readBody(req);
      const slot = (v) => parseInt(v, 10) - 1; // API uses 1-based slots
      let ok = false;
      switch (p) {
        case '/api/assign': ok = hub.assign(slot(b.slot), b.id == null ? null : String(b.id)); break;
        case '/api/swap': ok = hub.swap(slot(b.a), slot(b.b)); break;
        case '/api/move': ok = hub.move(slot(b.slot), b.dir); break;
        case '/api/config': ok = hub.setConfig(String(b.id), b.config || {}); break;
        case '/api/rename': ok = hub.rename(String(b.id), b.name); break;
        case '/api/forget': ok = hub.forget(String(b.id)); break;
        default: return json(res, 404, { error: 'unknown endpoint' });
      }
      return json(res, ok ? 200 : 400, { ok, ...hub.state() });
    }

    if (req.method === 'GET') {
      if (p === '/') return serveStatic(req, res, 'index.html');
      return serveStatic(req, res, p.replace(/^\/+/, ''));
    }
    return send(res, 404, 'not found', 'text/plain');
  }

  const httpServer = http.createServer((req, res) => onRequest(req, res, false).catch(() => { try { res.destroy(); } catch { /* ignore */ } }));
  const httpsServer = https.createServer({ key: tls.key, cert: tls.cert }, (req, res) => onRequest(req, res, true).catch(() => { try { res.destroy(); } catch { /* ignore */ } }));

  // ---- websockets ----
  const controllers = new Set();
  const viewers = new Map();   // vid -> { vid, conn, slot, dev, last }  (OBS / Cue Stream pages playing WebRTC)

  const release = (v) => {
    if (!v.dev) return;
    const d = hub.devices.get(v.dev);
    if (d && d.conn && d.conn.open) d.conn.send(JSON.stringify({ t: 'viewer-gone', vid: v.vid }));
    v.dev = null;
  };
  const pushSource = (v) => {
    const d = hub.slotDevice(v.slot);
    const msg = JSON.stringify({ t: 'source', slot: v.slot + 1, id: d ? d.id : null, name: d ? d.name : null, online: !!(d && d.conn && d.conn.open), config: d ? d.config : null });
    if (msg === v.last) return;
    const prev = v.last ? JSON.parse(v.last) : null;
    v.last = msg;
    if (prev && (prev.id !== (d ? d.id : null) || prev.online !== !!(d && d.conn && d.conn.open))) release(v);
    v.conn.send(msg);
  };
  const broadcast = (obj) => { const s = JSON.stringify(obj); for (const c of controllers) c.send(s); };
  hub.on('state', (st) => broadcast({ t: 'state', ...st }));
  hub.on('stats', (stats) => broadcast({ t: 'stats', stats }));
  hub.on('state', () => { for (const v of viewers.values()) pushSource(v); });

  const onWs = (conn, req, url) => {
    conn.on('error', () => {});
    if (url.pathname === '/ws/produce') {
      let dev = null;
      conn.on('message', (data, isBinary) => {
        if (isBinary) { if (dev) hub.frame(dev, data); return; }
        let msg; try { msg = JSON.parse(data); } catch { return; }
        if (msg.t === 'hello' && !dev) dev = hub.connectProducer(conn, msg);
        else if (msg.t === 'name' && dev && !dev.nameLocked) { dev.name = String(msg.name || '').slice(0, 40) || dev.name; hub._save(); hub._changed(); }
        else if (msg.t === 'ping') conn.send('{"t":"pong"}');
        else if (msg.t === 'rtcstats' && dev) hub.setRtcStats(dev, msg);
        else if ((msg.t === 'sig' || msg.t === 'ice') && dev) {
          const v = viewers.get(msg.vid);
          if (v && v.dev === dev.id && v.conn.open) { const ip = conn.socket && conn.socket.remoteAddress; v.conn.send(JSON.stringify({ t: msg.t, sdp: unmdnsSdp(msg.sdp, ip), candidate: unmdns(msg.candidate, ip) })); }
        }
      });
      conn.on('close', () => { if (dev) hub.disconnectProducer(dev, conn); });
    } else if (url.pathname === '/ws/view') {
      const slot = parseInt(url.searchParams.get('slot'), 10) - 1;
      if (!(slot >= 0 && slot < slotCount)) { conn.close(1008); return; }
      const v = { vid: crypto.randomBytes(6).toString('hex'), conn, slot, dev: null, last: '' };
      viewers.set(v.vid, v);
      pushSource(v);
      conn.on('message', (data, isBinary) => {
        if (isBinary) return;
        let m; try { m = JSON.parse(data); } catch { return; }
        const d = hub.slotDevice(v.slot);
        if (m.t === 'want') {
          if (d && d.conn && d.conn.open) {
            if (v.dev && v.dev !== d.id) release(v);
            if (v.dev === d.id) release(v);            // fresh start for this viewer
            v.dev = d.id;
            d.conn.send(JSON.stringify({ t: 'viewer', vid: v.vid }));
          }
        } else if ((m.t === 'sig' || m.t === 'ice') && v.dev) {
          const dd = hub.devices.get(v.dev);
          if (dd && dd.conn && dd.conn.open) dd.conn.send(JSON.stringify({ t: m.t, vid: v.vid, sdp: m.sdp, candidate: m.candidate }));
        }
      });
      conn.on('close', () => { release(v); viewers.delete(v.vid); });
    } else if (url.pathname === '/ws/control') {
      controllers.add(conn);
      conn.send(JSON.stringify({ t: 'state', ...hub.state(), ...info() }));
      conn.on('message', (data, isBinary) => {
        if (isBinary) return;
        let m; try { m = JSON.parse(data); } catch { return; }
        const slot = (v) => parseInt(v, 10) - 1;
        switch (m.t) {
          case 'assign': hub.assign(slot(m.slot), m.id == null ? null : String(m.id)); break;
          case 'swap': hub.swap(slot(m.a), slot(m.b)); break;
          case 'move': hub.move(slot(m.slot), m.dir); break;
          case 'config': hub.setConfig(String(m.id), m.config || {}); break;
          case 'rename': hub.rename(String(m.id), m.name); break;
          case 'forget': hub.forget(String(m.id)); break;
          default: break;
        }
      });
      conn.on('close', () => controllers.delete(conn));
    } else {
      conn.close(1008);
    }
  };
  attach(httpServer, onWs);
  attach(httpsServer, onWs);

  // ---- keep "no signal" frames flowing so OBS sources stay alive ----
  hub.on('tick', () => {
    for (let n = 0; n < slotCount; n++) {
      if (hub.slotSubs[n].size && !hub.slotLive(n) && placeholders[n]) for (const fn of hub.slotSubs[n]) fn(placeholders[n]);
    }
  });

  ports.http = await listen(httpServer, opts.httpPort ?? 5757, host);
  try {
    ports.https = await listen(httpsServer, opts.httpsPort ?? 5758, host);
  } catch (e) {
    httpServer.close();
    throw e;
  }

  return {
    hub, ports, tls, info,
    httpPort: ports.http, httpsPort: ports.https,
    async stop() {
      hub.close();
      for (const c of controllers) c.close(1001);
      for (const d of hub.devices.values()) if (d.conn) d.conn.close(1001);
      await Promise.all([httpServer, httpsServer].map((s) => new Promise((r) => { s.close(() => r()); s.closeAllConnections?.(); })));
    },
  };
}

module.exports = { _unmdns: unmdns, start, lanAddresses };
