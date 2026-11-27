'use strict';
// Self-signed TLS certificate generator using only node:crypto (hand-built DER).
// iPhones need HTTPS to allow camera access from a web page on the local network.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');

// ---- minimal DER encoder ----
function len(n) {
  if (n < 128) return Buffer.from([n]);
  const bytes = [];
  while (n > 0) { bytes.unshift(n & 0xff); n >>= 8; }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const tlv = (tag, content) => Buffer.concat([Buffer.from([tag]), len(content.length), content]);
const seq = (...p) => tlv(0x30, Buffer.concat(p));
const set = (...p) => tlv(0x31, Buffer.concat(p));
const octet = (b) => tlv(0x04, b);
const utf8 = (s) => tlv(0x0c, Buffer.from(s, 'utf8'));
const bool = (v) => tlv(0x01, Buffer.from([v ? 0xff : 0x00]));
const nul = () => Buffer.from([0x05, 0x00]);
const ctx = (n, content) => tlv(0xa0 | n, content);
function int(buf) {
  if (typeof buf === 'number') buf = Buffer.from([buf]);
  let i = 0;
  while (i < buf.length - 1 && buf[i] === 0) i++;
  buf = buf.subarray(i);
  if (buf[0] & 0x80) buf = Buffer.concat([Buffer.from([0]), buf]);
  return tlv(0x02, buf);
}
function oid(str) {
  const p = str.split('.').map(Number);
  const out = [p[0] * 40 + p[1]];
  for (let i = 2; i < p.length; i++) {
    let v = p[i];
    const chunk = [v & 0x7f];
    v >>= 7;
    while (v > 0) { chunk.unshift((v & 0x7f) | 0x80); v >>= 7; }
    out.push(...chunk);
  }
  return tlv(0x06, Buffer.from(out));
}
function utcTime(d) {
  const p = (n) => String(n).padStart(2, '0');
  const s = p(d.getUTCFullYear() % 100) + p(d.getUTCMonth() + 1) + p(d.getUTCDate()) +
    p(d.getUTCHours()) + p(d.getUTCMinutes()) + p(d.getUTCSeconds()) + 'Z';
  return tlv(0x17, Buffer.from(s, 'ascii'));
}
const bitString = (b, unused = 0) => tlv(0x03, Buffer.concat([Buffer.from([unused]), b]));

const OID = {
  sha256rsa: '1.2.840.113549.1.1.11',
  cn: '2.5.4.3',
  basicConstraints: '2.5.29.19',
  keyUsage: '2.5.29.15',
  extKeyUsage: '2.5.29.37',
  serverAuth: '1.3.6.1.5.5.7.3.1',
  san: '2.5.29.17',
};

function ext(oidStr, critical, value) {
  return seq(oid(oidStr), ...(critical ? [bool(true)] : []), octet(value));
}

function ipBytes(ip) {
  if (net.isIPv4(ip)) return Buffer.from(ip.split('.').map(Number));
  return null; // IPv6 SANs not needed for LAN pairing
}

function generate({ hosts, ips, days = 800 }) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const name = seq(set(seq(oid(OID.cn), utf8('CueCam'))));
  const now = Date.now();
  const notBefore = new Date(now - 24 * 3600 * 1000);
  const notAfter = new Date(now + days * 24 * 3600 * 1000);
  const sigAlg = seq(oid(OID.sha256rsa), nul());

  const sanItems = [];
  for (const h of hosts) sanItems.push(tlv(0x82, Buffer.from(h, 'ascii')));
  for (const ip of ips) { const b = ipBytes(ip); if (b) sanItems.push(tlv(0x87, b)); }

  const extensions = ctx(3, seq(
    ext(OID.basicConstraints, true, seq(bool(false))),
    ext(OID.keyUsage, true, bitString(Buffer.from([0xa0]), 5)), // digitalSignature, keyEncipherment
    ext(OID.extKeyUsage, false, seq(oid(OID.serverAuth))),
    ext(OID.san, false, seq(...sanItems))
  ));

  const serial = crypto.randomBytes(16); serial[0] &= 0x7f; if (serial[0] === 0) serial[0] = 1;
  const tbs = seq(
    ctx(0, int(2)),
    int(serial),
    sigAlg,
    name,
    seq(utcTime(notBefore), utcTime(notAfter)),
    name,
    spki,
    extensions
  );
  const signature = crypto.sign('sha256', tbs, privateKey);
  const der = seq(tbs, sigAlg, bitString(signature));
  const b64 = der.toString('base64').match(/.{1,64}/g).join('\n');
  return {
    der,
    cert: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`,
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    notAfter: notAfter.getTime(),
  };
}

// Load a cached cert from dataDir, or make a new one when the LAN addresses changed / it is expiring.
function ensure(dataDir, hosts, ips) {
  const dir = path.join(dataDir, 'tls');
  fs.mkdirSync(dir, { recursive: true });
  const meta = path.join(dir, 'meta.json');
  const want = [...new Set(ips)].sort().join(',') + '|' + [...new Set(hosts)].sort().join(',');
  try {
    const m = JSON.parse(fs.readFileSync(meta, 'utf8'));
    if (m.want === want && m.notAfter - Date.now() > 30 * 24 * 3600 * 1000) {
      const cert = fs.readFileSync(path.join(dir, 'cert.pem'), 'utf8');
      return {
        cert,
        key: fs.readFileSync(path.join(dir, 'key.pem'), 'utf8'),
        der: Buffer.from(cert.replace(/-----[^-]+-----|\s/g, ''), 'base64'),
      };
    }
  } catch { /* regenerate */ }
  const g = generate({ hosts, ips });
  fs.writeFileSync(path.join(dir, 'cert.pem'), g.cert);
  fs.writeFileSync(path.join(dir, 'key.pem'), g.key, { mode: 0o600 });
  fs.writeFileSync(meta, JSON.stringify({ want, notAfter: g.notAfter }));
  return g;
}

module.exports = { generate, ensure };
