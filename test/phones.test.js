'use strict';
// Phone camera server: HTTPS with its own certificate, join key, offer/answer relay and tally.
//   node test/phones.test.js
const assert = require('assert');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { PhoneCams } = require('../src/main/phones');
const { createSelfSignedCert } = require('../src/main/selfcert');

function req(port, method, p, body, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = https.request({ host: '127.0.0.1', port, method, path: p, rejectUnauthorized: false, agent: false, headers: { 'Content-Type': 'application/json', ...extraHeaders } }, (res) => {
      const cert = res.socket && res.socket.getPeerCertificate ? res.socket.getPeerCertificate() : null;
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8'), cert }));
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

(async () => {
  // certificate: valid X.509, covers the names asked for, works for TLS
  const c = createSelfSignedCert({ names: ['localhost', '127.0.0.1', '10.1.2.3'] });
  const x = new crypto.X509Certificate(c.cert);
  assert.ok(x.verify(x.publicKey), 'self-signed signature verifies');
  assert.match(x.subjectAltName, /IP Address:10\.1\.2\.3/);
  assert.ok(new Date(x.validTo) > new Date(Date.now() + 300 * 86400000), 'valid for about a year');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-phones-test-'));
  const sent = [];
  let pc = new PhoneCams({ dir, send: (ch, p) => sent.push([ch, p]) });
  const info = await pc.start({ port: 18765 });
  assert.ok(info.running, info.error);
  const port = info.port;
  const key = info.key;
  const id = 'ph-test-123456';

  // the page is served over HTTPS
  const page = await req(port, 'GET', '/');
  assert.equal(page.status, 200);
  assert.match(page.text, /Cue Stream camera/);
  assert.ok(page.cert && page.cert.subject, 'TLS certificate presented');

  // wrong key is refused
  const bad = await req(port, 'POST', `/api/hello?k=wrong&id=${id}`, { name: 'x' });
  assert.equal(bad.status, 403);

  // hello registers the phone
  const hi = await req(port, 'POST', `/api/hello?k=${key}&id=${id}`, { name: 'Balcony', model: 'iPhone' });
  assert.equal(hi.status, 200);
  assert.equal(pc.list()[0].name, 'Balcony');

  // offer is passed to the studio and its answer comes back
  const offerP = req(port, 'POST', `/api/offer?k=${key}&id=${id}`, { sdp: 'v=0 offer', name: 'Balcony' });
  await new Promise((r) => setTimeout(r, 150));
  const offer = sent.find(([ch]) => ch === 'phones:offer');
  assert.ok(offer, 'studio received the offer');
  assert.equal(offer[1].sdp, 'v=0 offer');
  assert.ok(pc.answer(id, 'v=0 answer'));
  const ans = await offerP;
  assert.equal(ans.status, 200);
  assert.equal(JSON.parse(ans.text).sdp, 'v=0 answer');

  // the studio can refuse with a reason
  const offer2 = req(port, 'POST', `/api/offer?k=${key}&id=${id}`, { sdp: 'v=0 again' });
  await new Promise((r) => setTimeout(r, 100));
  pc.answer(id, { error: 'nope' });
  const ans2 = await offer2;
  assert.equal(ans2.status, 503);
  assert.match(ans2.text, /nope/);

  // tally travels over the event stream
  const events = await new Promise((resolve, reject) => {
    const got = [];
    const r = https.get({ host: '127.0.0.1', port, path: `/api/events?k=${key}&id=${id}&name=Balcony`, rejectUnauthorized: false }, (res) => {
      res.setEncoding('utf8');
      res.on('data', (d) => {
        got.push(d);
        const text = got.join('');
        if (text.includes('"live":false') && !got.sent) { got.sent = true; pc.command(id, { type: 'tally', live: true }); }
        if (text.includes('"live":true')) { r.destroy(); resolve(text); }
      });
    });
    r.on('error', (e) => { if (!/aborted|socket hang up/.test(e.message)) reject(e); });
    setTimeout(() => reject(new Error('no tally event')), 3000);
  });
  assert.match(events, /"type":"tally","live":true/);
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(sent.some(([ch, p]) => ch === 'phones:gone' && p.id === id), 'studio told when the phone page closes');

  // the join key and certificate are kept between launches; a new key locks old links out
  pc.stop();
  pc = new PhoneCams({ dir, send: () => {} });
  const again = await pc.start({ port: 18765 });
  assert.equal(again.key, key);
  const fresh = await pc.start({ port: 18765, newKey: true });
  assert.notEqual(fresh.key, key);
  assert.equal((await req(port, 'POST', `/api/hello?k=${key}&id=${id}`, {})).status, 403);
  assert.ok(fresh.urls.every((u) => u.url.startsWith('https://') && u.url.includes(`?k=${fresh.key}`)));

  // a busy port is reported, not thrown
  const other = new PhoneCams({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'cs-phones-test-')), send: () => {} });
  const busy = await other.start({ port: 18765 });
  assert.ok(!busy.running && /in use/.test(busy.error), busy.error);
  pc.stop();
  console.log('PASS phones');
  process.exit(0);
})().catch((e) => { console.error('FAIL phones', e); process.exit(1); });
