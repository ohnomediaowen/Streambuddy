'use strict';
// The RTMPS fallback tunnel forwards plain TCP from ffmpeg into TLS.
const assert = require('assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const tls = require('tls');
const { openTunnel, parseRtmps } = require('../src/main/tlsTunnel');

assert.deepStrictEqual(parseRtmps('rtmps://live-api-s.facebook.com:443/rtmp/KEY?s=1'), { host: 'live-api-s.facebook.com', port: 443, path: '/rtmp/KEY?s=1' });
assert.strictEqual(parseRtmps('rtmps://edgetee-upload.fbcdn.net/rtmp/').port, 443);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-tls-'));
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem')], { stdio: 'ignore' });
const server = tls.createServer({ key: fs.readFileSync(path.join(dir, 'k.pem')), cert: fs.readFileSync(path.join(dir, 'c.pem')) }, (s) => s.pipe(s));
server.listen(0, '127.0.0.1', async () => {
  const port = server.address().port;
  const t = await openTunnel(`rtmps://localhost:${port}/rtmp/abc`, { insecure: true });
  assert.ok(/^rtmp:\/\/127\.0\.0\.1:\d+\/rtmp\/abc$/.test(t.localUrl), t.localUrl);
  const lp = parseInt(/:(\d+)\//.exec(t.localUrl)[1], 10);
  const c = net.connect(lp, '127.0.0.1', () => c.write('hello-rtmp-handshake'));
  c.on('data', (d) => {
    assert.strictEqual(d.toString(), 'hello-rtmp-handshake');
    console.log('PASS tlsTunnel (plain -> TLS -> echo round trip)');
    c.destroy(); t.close(); server.close(); process.exit(0);
  });
});
setTimeout(() => { console.error('FAIL timeout'); process.exit(1); }, 8000);
