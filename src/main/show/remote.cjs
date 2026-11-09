// Remote control: lets an iPad (or any browser), a Stream Deck or Bitfocus Companion run the show.
// Nothing here plays audio — commands are passed to the show window, which runs them exactly as if
// they came from its own keyboard, and the show's state is streamed back to the remote page.
//
//   HTTP  http://<this computer>:<port>/          the touch remote (add it to the iPad home screen)
//         GET or POST /api/<command>              one-shot commands for Companion / Stream Deck
//         GET /api/state, GET /api/events (SSE), POST /api/action (JSON)   used by the remote page
//   OSC   UDP <oscPort>, address /cueline/<command> (the same commands)
//
// Commands: go, stop, panic, pause, resume, next, previous, top, clear,
//           scene/<number or name> (to preview in studio mode, else to program),
//           scene/<number or name>/program, transition, cut, studiomode[/on|off], golive (toggle), record (toggle),
//           cue/<number>/start, cue/<number>/standby,
//           pad/<bank>/<n>[/play|pause|stop|loop|release], pads/stop, pads/fade,
//           playlist/play|pause|toggle|stop|next|previous, playlist/volume?value=<dB>
'use strict';
const http = require('node:http');
const dgram = require('node:dgram');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const STATIC = {
  '/': ['remote.html', 'text/html; charset=utf-8'],
  '/remote': ['remote.html', 'text/html; charset=utf-8'],
  // The built copies run on older iPads too (see scripts/build-remote.cjs).
  '/remote.js': ['remote.build.js', 'text/javascript; charset=utf-8'],
  '/remote-compat.js': ['remote-compat.js', 'text/javascript; charset=utf-8'],
  '/remote.css': ['remote.build.css', 'text/css; charset=utf-8'],
  '/manifest.webmanifest': ['remote.webmanifest', 'application/manifest+json'],
  '/icon.svg': ['remote-icon.svg', 'image/svg+xml'],
  '/icon.png': ['remote-icon.png', 'image/png'],
};

const LIST_CMDS = new Set(['go', 'stop', 'panic', 'pause', 'resume', 'next', 'previous', 'top', 'clear', 'cue']);
const PAD_CMDS = new Set(['pad', 'pads']);

function addresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push({ name, address: a.address });
  }
  return out;
}

// "/cueline/pad/A/3/stop" or "/api/go" -> an action for the show window, or null.
function commandFromPath(parts, value) {
  const p = parts.filter(Boolean).map((s) => decodeURIComponent(s));
  if (p[0] === 'cueline' || p[0] === 'api') p.shift();
  const [cmd, a, b, c] = p.map((s) => s.toLowerCase());
  const raw = p;
  switch (cmd) {
    case 'go': return { type: 'go' };
    case 'stop': return { type: 'stopAll' };
    case 'panic': return { type: 'stopAll', hard: true };
    case 'pause': return { type: 'pauseAll' };
    case 'resume': return { type: 'resumeAll' };
    case 'next': return { type: 'playhead', delta: 1 };
    case 'previous': case 'prev': return { type: 'playhead', delta: -1 };
    case 'top': return { type: 'playhead', top: true };
    case 'clear': return { type: 'clearStandby' };
    case 'cue':
      if (!a) return null;
      if (b === 'start' || b === 'go') return { type: 'startCueNumber', number: raw[1] };
      if (b === 'standby' || b === 'playhead' || !b) return { type: 'playheadToNumber', number: raw[1] };
      return null;
    case 'playlist':
      if (['play', 'pause', 'toggle', 'stop', 'next', 'previous'].includes(a)) return { type: 'playlist', op: a };
      if (a === 'prev') return { type: 'playlist', op: 'previous' };
      if (a === 'volume' && Number.isFinite(value)) return { type: 'playlistVolume', db: value };
      return null;
    case 'scene': {
      if (!a) return null;
      const n = parseInt(raw[1], 10);
      const ref = String(n) === raw[1] ? { index: n } : { name: raw[1] };
      return { type: 'scene', ...ref, to: b === 'program' || b === 'live' ? 'program' : undefined };
    }
    case 'transition': return { type: 'transition' };
    case 'golive': return { type: 'goLive' };
    case 'record': return { type: 'record' };
    case 'cut': return { type: 'cut' };
    case 'studiomode':
      return { type: 'studioMode', on: a === 'on' ? true : a === 'off' ? false : value === 1 ? true : value === 0 ? false : undefined };
    case 'pads':
      if (a === 'stop') return { type: 'padStopAll' };
      if (a === 'fade') return { type: 'padFadeAll' };
      return null;
    case 'pad': {
      const index = parseInt(b, 10);
      if (!a || !(index >= 1)) return null;
      if (c === 'play' || c === 'pause' || c === 'stop' || c === 'loop') return { type: 'padAt', bank: raw[1], index, op: c };
      if (c === 'release') return { type: 'padAt', bank: raw[1], index, down: false };
      // A value of 0 is a release (for "play while held" pads); anything else, or nothing, is a press.
      if (value === 0 || value === false) return { type: 'padAt', bank: raw[1], index, down: false };
      return { type: 'padAt', bank: raw[1], index, down: true, tap: value == null };
    }
    default: return null;
  }
}

// ---------- minimal OSC decoding ----------

function oscString(buf, at) {
  let end = at;
  while (end < buf.length && buf[end] !== 0) end++;
  const s = buf.toString('utf8', at, end);
  return [s, (end + 4) & ~3];
}

function oscMessages(buf, out = []) {
  if (buf.length >= 8 && buf.toString('ascii', 0, 8) === '#bundle\0') {
    let at = 16;
    while (at + 4 <= buf.length) {
      const size = buf.readInt32BE(at);
      at += 4;
      if (size <= 0 || at + size > buf.length) break;
      oscMessages(buf.subarray(at, at + size), out);
      at += size;
    }
    return out;
  }
  let [address, at] = oscString(buf, 0);
  if (!address.startsWith('/')) return out;
  const args = [];
  if (at < buf.length && buf[at] === 0x2c) {
    let tags;
    [tags, at] = oscString(buf, at);
    for (const t of tags.slice(1)) {
      if (t === 'i') { args.push(buf.readInt32BE(at)); at += 4; } else if (t === 'f') { args.push(buf.readFloatBE(at)); at += 4; } else if (t === 's') { let s; [s, at] = oscString(buf, at); args.push(s); } else if (t === 'T') args.push(true);
      else if (t === 'F') args.push(false);
      else if (t === 'd') { args.push(buf.readDoubleBE(at)); at += 8; } else if (t === 'h') { args.push(Number(buf.readBigInt64BE(at))); at += 8; } else break;
    }
  }
  out.push({ address, args });
  return out;
}

// deckFile: where the remote's button deck layout is kept (shared by every remote).
function createRemote({ rendererDir, getWindow, deckFile = null }) {
  const R = {
    cfg: { enabled: false }, server: null, osc: null, error: null, oscError: null,
    clients: new Set(), structure: null, structureText: '', live: null, frames: {}, deck: undefined,
  };

  function loadDeck() {
    if (R.deck !== undefined) return R.deck;
    R.deck = null;
    try { const f = typeof deckFile === 'function' ? deckFile() : deckFile; if (f) R.deck = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { /* none yet */ }
    return R.deck;
  }

  function saveDeck(deck) {
    R.deck = deck;
    try {
      const f = typeof deckFile === 'function' ? deckFile() : deckFile;
      if (f) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(deck, null, 1)); }
    } catch { /* keep it in memory */ }
    for (const c of R.clients) sse(c, 'deck', deck);
  }

  const send = (ch, payload) => { const w = getWindow(); if (w && !w.isDestroyed()) w.webContents.send(ch, payload); };
  const notifyClients = () => send('remote:clients', R.clients.size);

  function allowed(action) {
    if (!action) return false;
    const scope = R.cfg.scope || 'both';
    const isPad = /^(pad|playlist)/.test(action.type);
    if (scope === 'list' && isPad) return false;
    if (scope === 'pads' && !isPad) return false;
    return true;
  }

  function dispatch(action, via) {
    if (!allowed(action)) return false;
    send('remote:action', { ...action, via });
    return true;
  }

  function pinOk(req, url) {
    if (!R.cfg.pin) return true;
    const given = req.headers['x-cueline-pin'] || url.searchParams.get('pin') || '';
    return String(given) === String(R.cfg.pin);
  }

  function json(res, code, body) {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify(body));
  }

  function snapshot() {
    return { scope: R.cfg.scope || 'both', pin: !!R.cfg.pin, structure: R.structure, live: R.live, deck: loadDeck() };
  }

  function sse(res, event, data) {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  function readBody(req) {
    return new Promise((resolve) => {
      let body = '';
      req.on('data', (d) => { body += d; if (body.length > 64 * 1024) req.destroy(); });
      req.on('end', () => resolve(body));
      req.on('error', () => resolve(''));
    });
  }

  async function onRequest(req, res) {
    let url;
    try { url = new URL(req.url, 'http://remote'); } catch { res.writeHead(400); res.end(); return; }
    const route = url.pathname.replace(/\/+$/, '') || '/';
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type, x-cueline-pin', 'Access-Control-Allow-Methods': 'GET, POST' });
      res.end();
      return;
    }
    if (STATIC[route] && req.method === 'GET') {
      const [file, type] = STATIC[route];
      fs.readFile(path.join(rendererDir, file), (err, data) => {
        if (err) { res.writeHead(404); res.end('Not found'); return; }
        res.writeHead(200, {
          'Content-Type': type, 'Cache-Control': 'no-cache',
          'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'",
        });
        res.end(data);
      });
      return;
    }
    if (!route.startsWith('/api')) { res.writeHead(404); res.end('Not found'); return; }
    if (!pinOk(req, url)) { json(res, 401, { ok: false, error: 'PIN required' }); return; }

    if (route === '/api/state') { json(res, 200, { ok: true, ...snapshot() }); return; }
    // Small JPEG snapshots of the studio's program and preview (a few a second while remotes are open).
    const fm = /^\/api\/frame\/(program|preview)(?:\.jpg)?$/.exec(route);
    if (fm) {
      const f = R.frames[fm[1]];
      if (!f) { res.writeHead(204, { 'Cache-Control': 'no-store' }); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store', 'Content-Length': f.length });
      res.end(f);
      return;
    }
    if (route === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write('retry: 1500\n\n');
      sse(res, 'hello', snapshot());
      R.clients.add(res);
      notifyClients();
      const ping = setInterval(() => res.write(': ping\n\n'), 15000);
      req.on('close', () => { clearInterval(ping); R.clients.delete(res); notifyClients(); });
      return;
    }
    if (route === '/api/deck') {
      if (req.method === 'POST') {
        let deck = null;
        try { deck = JSON.parse(await readBody(req)); } catch { /* bad JSON */ }
        if (!deck || typeof deck !== 'object' || !Array.isArray(deck.pages)) { json(res, 400, { ok: false, error: 'Expected a deck' }); return; }
        saveDeck(deck);
        json(res, 200, { ok: true });
        return;
      }
      json(res, 200, { ok: true, deck: loadDeck() });
      return;
    }
    if (route === '/api/action' && req.method === 'POST') {
      let action = null;
      try { action = JSON.parse(await readBody(req)); } catch { /* bad JSON */ }
      if (!action || typeof action.type !== 'string') { json(res, 400, { ok: false, error: 'Expected {"type": ...}' }); return; }
      json(res, dispatch(action, 'remote') ? 200 : 403, { ok: allowed(action) });
      return;
    }
    const v = url.searchParams.get('value');
    const action = commandFromPath(route.split('/'), v == null ? undefined : Number(v));
    if (!action) { json(res, 404, { ok: false, error: `Unknown command ${route}` }); return; }
    if (!dispatch(action, 'http')) { json(res, 403, { ok: false, error: 'Not allowed by this computer’s remote settings' }); return; }
    if (action.tap) setTimeout(() => dispatch({ ...action, down: false, tap: false }, 'http'), 30);
    json(res, 200, { ok: true });
  }

  function stopServers() {
    for (const c of R.clients) { try { c.end(); } catch { /* gone */ } }
    R.clients.clear();
    if (R.server) { try { R.server.close(); } catch { /* closed */ } R.server = null; }
    if (R.osc) { try { R.osc.close(); } catch { /* closed */ } R.osc = null; }
    notifyClients();
  }

  function configure(cfg) {
    const next = {
      enabled: !!cfg?.enabled,
      port: Math.min(65535, Math.max(1024, cfg?.port | 0 || 53080)),
      osc: cfg?.osc !== false,
      oscPort: Math.min(65535, Math.max(1024, cfg?.oscPort | 0 || 53001)),
      pin: String(cfg?.pin || '').trim().slice(0, 12),
      scope: ['both', 'list', 'pads'].includes(cfg?.scope) ? cfg.scope : 'both',
    };
    const same = JSON.stringify(next) === JSON.stringify(R.cfg) && (R.server || !next.enabled);
    R.cfg = next;
    if (same) return info();
    stopServers();
    R.error = null;
    R.oscError = null;
    if (!next.enabled) return info();

    const server = http.createServer((req, res) => { onRequest(req, res).catch(() => { try { res.writeHead(500); res.end(); } catch { /* gone */ } }); });
    server.on('error', (e) => {
      R.error = e.code === 'EADDRINUSE' ? `Port ${next.port} is already in use` : String(e.message || e);
      R.server = null;
      send('remote:info', info());
    });
    server.listen(next.port, '0.0.0.0', () => send('remote:info', info()));
    R.server = server;

    if (next.osc) {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      sock.on('error', (e) => {
        R.oscError = e.code === 'EADDRINUSE' ? `OSC port ${next.oscPort} is already in use` : String(e.message || e);
        try { sock.close(); } catch { /* closed */ }
        R.osc = null;
        send('remote:info', info());
      });
      sock.on('message', (buf) => {
        let msgs = [];
        try { msgs = oscMessages(buf); } catch { return; }
        for (const m of msgs) {
          const action = commandFromPath(m.address.split('/'), m.args.length ? (typeof m.args[0] === 'boolean' ? m.args[0] : Number(m.args[0])) : undefined);
          if (!action) continue;
          if (dispatch(action, 'osc') && action.tap) setTimeout(() => dispatch({ ...action, down: false, tap: false }, 'osc'), 30);
        }
      });
      sock.bind(next.oscPort, () => send('remote:info', info()));
      R.osc = sock;
    }
    return info();
  }

  function info() {
    return {
      enabled: R.cfg.enabled,
      running: !!R.server && !R.error,
      port: R.cfg.port,
      osc: !!R.osc && !R.oscError,
      oscPort: R.cfg.oscPort,
      error: R.error,
      oscError: R.oscError,
      clients: R.clients.size,
      addresses: addresses(),
    };
  }

  // The show window streams its state here while remotes are connected.
  function setState({ structure, live }) {
    if (structure) {
      const text = JSON.stringify(structure);
      if (text !== R.structureText) {
        R.structureText = text;
        R.structure = structure;
        for (const c of R.clients) sse(c, 'structure', structure);
      }
    }
    if (live) {
      R.live = live;
      for (const c of R.clients) sse(c, 'live', live);
    }
  }

  function setFrame(kind, bytes) {
    if (kind !== 'program' && kind !== 'preview') return;
    R.frames[kind] = bytes && bytes.length ? Buffer.from(bytes) : null;
  }

  return { configure, info, setState, setFrame, stop: stopServers };
}

module.exports = { createRemote, commandFromPath, oscMessages };
