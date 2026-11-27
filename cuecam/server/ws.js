'use strict';
// Minimal RFC 6455 WebSocket server (no dependencies).
// Supports text/binary messages, fragmentation, ping/pong, close.

const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_PAYLOAD = 16 * 1024 * 1024;

class WSConnection extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.open = true;
    this.lastRx = Date.now();
    this._buf = Buffer.alloc(0);
    this._frags = [];
    this._fragOp = 0;
    socket.setNoDelay(true);
    socket.on('data', (d) => this._onData(d));
    socket.on('close', () => this._closed(1006));
    socket.on('error', () => this._closed(1006));
  }

  get bufferedAmount() { return this.socket.writableLength; }

  _closed(code) {
    if (!this.open) return;
    this.open = false;
    this.emit('close', code);
  }

  _onData(chunk) {
    this.lastRx = Date.now();
    this._buf = this._buf.length ? Buffer.concat([this._buf, chunk]) : chunk;
    for (;;) {
      const b = this._buf;
      if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0;
      const op = b[0] & 0x0f;
      const masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (b.length < 4) return;
        len = b.readUInt16BE(2); off = 4;
      } else if (len === 127) {
        if (b.length < 10) return;
        const big = b.readBigUInt64BE(2);
        if (big > BigInt(MAX_PAYLOAD)) return this.close(1009);
        len = Number(big); off = 10;
      }
      if (len > MAX_PAYLOAD) return this.close(1009);
      const maskLen = masked ? 4 : 0;
      if (b.length < off + maskLen + len) return;
      let payload = b.subarray(off + maskLen, off + maskLen + len);
      if (masked) {
        const mask = b.subarray(off, off + 4);
        const out = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) out[i] = payload[i] ^ mask[i & 3];
        payload = out;
      } else {
        payload = Buffer.from(payload); // detach from the rolling buffer
      }
      this._buf = b.subarray(off + maskLen + len);
      this._frame(fin, op, payload);
      if (!this.open) return;
    }
  }

  _frame(fin, op, payload) {
    if (op === 0x8) { this.close(1000); return; }
    if (op === 0x9) { this._send(0xA, payload); return; }
    if (op === 0xA) return;
    if (op === 0x1 || op === 0x2) {
      this._fragOp = op;
      this._frags = [payload];
    } else if (op === 0x0) {
      this._frags.push(payload);
    } else {
      return;
    }
    if (!fin) return;
    const data = this._frags.length === 1 ? this._frags[0] : Buffer.concat(this._frags);
    const isText = this._fragOp === 0x1;
    this._frags = [];
    this.emit('message', isText ? data.toString('utf8') : data, !isText);
  }

  _send(op, payload) {
    if (!this.open || this.socket.destroyed) return false;
    const len = payload.length;
    let head;
    if (len < 126) {
      head = Buffer.from([0x80 | op, len]);
    } else if (len < 65536) {
      head = Buffer.alloc(4); head[0] = 0x80 | op; head[1] = 126; head.writeUInt16BE(len, 2);
    } else {
      head = Buffer.alloc(10); head[0] = 0x80 | op; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2);
    }
    this.socket.write(head);
    return this.socket.write(payload);
  }

  send(data) {
    if (typeof data === 'string') return this._send(0x1, Buffer.from(data, 'utf8'));
    return this._send(0x2, data);
  }

  close(code = 1000) {
    if (!this.open) return;
    const p = Buffer.alloc(2); p.writeUInt16BE(code);
    try { this._send(0x8, p); this.socket.end(); } catch { /* ignore */ }
    this._closed(code);
  }
}

// Attach to an http/https server. handler(conn, req, url) is called per upgrade.
function attach(server, handler) {
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key || String(req.headers.upgrade).toLowerCase() !== 'websocket') {
      socket.destroy();
      return;
    }
    const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    const url = new URL(req.url, 'http://x');
    handler(new WSConnection(socket), req, url);
  });
}

module.exports = { attach, WSConnection };
