'use strict';
// Makes a self-signed TLS certificate with Node's crypto only (no OpenSSL, no packages).
// Phones need HTTPS before Safari will let a web page use the camera, and on a local network
// there is no domain to get a real certificate for. The phone shows a warning once; after
// "visit this website" the page works.
const crypto = require('crypto');
const net = require('net');

function len(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  while (n > 0) { bytes.unshift(n & 0xff); n >>= 8; }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const tlv = (tag, body) => Buffer.concat([Buffer.from([tag]), len(body.length), body]);
const seq = (...parts) => tlv(0x30, Buffer.concat(parts));
const set = (...parts) => tlv(0x31, Buffer.concat(parts));
const ctx = (n, body) => tlv(0xa0 + n, body); // [n] EXPLICIT, constructed
const octet = (buf) => tlv(0x04, buf);
const bool = (v) => tlv(0x01, Buffer.from([v ? 0xff : 0]));
const utf8 = (s) => tlv(0x0c, Buffer.from(s, 'utf8'));

function int(buf) {
  let b = Buffer.from(buf);
  while (b.length > 1 && b[0] === 0 && !(b[1] & 0x80)) b = b.subarray(1);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return tlv(0x02, b);
}

function oid(str) {
  const p = str.split('.').map(Number);
  const out = [p[0] * 40 + p[1]];
  for (const n of p.slice(2)) {
    const enc = [n & 0x7f];
    let v = Math.floor(n / 128);
    while (v > 0) { enc.unshift((v & 0x7f) | 0x80); v = Math.floor(v / 128); }
    out.push(...enc);
  }
  return tlv(0x06, Buffer.from(out));
}

function time(d) {
  // UTCTime (YYMMDDHHMMSSZ) for years before 2050, as RFC 5280 requires.
  const pad = (n) => String(n).padStart(2, '0');
  const y = d.getUTCFullYear();
  const s = `${y < 2050 ? pad(y % 100) : y}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
  return tlv(y < 2050 ? 0x17 : 0x18, Buffer.from(s, 'ascii'));
}

function ipBytes(ip) {
  if (net.isIPv4(ip)) return Buffer.from(ip.split('.').map(Number));
  return null;
}

// names: hostnames and IPv4 addresses the certificate should cover.
function createSelfSignedCert({ commonName = 'Cue Stream', names = [], days = 397 } = {}) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const sigAlg = seq(oid('1.2.840.10045.4.3.2')); // ecdsa-with-SHA256
  const name = seq(set(seq(oid('2.5.4.3'), utf8(commonName))));
  const now = new Date(Date.now() - 60 * 60 * 1000);
  const until = new Date(now.getTime() + days * 86400000);
  const general = [];
  for (const n of names) {
    const ip = ipBytes(n);
    if (ip) general.push(tlv(0x87, ip)); // [7] iPAddress
    else if (n) general.push(tlv(0x82, Buffer.from(n, 'ascii'))); // [2] dNSName
  }
  const exts = [
    seq(oid('2.5.29.19'), bool(true), octet(seq())), // basicConstraints: not a CA
    seq(oid('2.5.29.15'), bool(true), octet(tlv(0x03, Buffer.from([0x05, 0xa0])))), // keyUsage: digitalSignature, keyEncipherment
    seq(oid('2.5.29.37'), octet(seq(oid('1.3.6.1.5.5.7.3.1')))), // extKeyUsage: serverAuth
  ];
  if (general.length) exts.push(seq(oid('2.5.29.17'), octet(seq(...general)))); // subjectAltName
  const tbs = seq(
    ctx(0, int(Buffer.from([2]))),
    int(crypto.randomBytes(16)),
    sigAlg,
    name,
    seq(time(now), time(until)),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
    ctx(3, seq(...exts)),
  );
  const sig = crypto.sign('sha256', tbs, { key: privateKey, dsaEncoding: 'der' });
  const der = seq(tbs, sigAlg, tlv(0x03, Buffer.concat([Buffer.from([0]), sig])));
  const b64 = der.toString('base64').replace(/.{64}/g, '$&\n');
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${b64}${b64.endsWith('\n') ? '' : '\n'}-----END CERTIFICATE-----\n`,
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    notAfter: until.toISOString(),
    names: [...names],
  };
}

module.exports = { createSelfSignedCert };
