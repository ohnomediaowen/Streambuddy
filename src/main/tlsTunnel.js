'use strict';
// Local plain-TCP -> TLS tunnel. Used for rtmps:// destinations (Facebook,
// Instagram) when the bundled ffmpeg was built without TLS support: ffmpeg
// streams plain RTMP to 127.0.0.1 and this tunnel wraps it in TLS.
const net = require('net');
const tls = require('tls');

function parseRtmps(url) {
  const m = /^rtmps:\/\/([^/:]+)(?::(\d+))?(\/.*)?$/i.exec(url);
  if (!m) return null;
  return { host: m[1], port: parseInt(m[2] || '443', 10), path: m[3] || '/' };
}

function openTunnel(url, { insecure = false } = {}) {
  const target = parseRtmps(url);
  if (!target) return Promise.reject(new Error('not an rtmps:// URL'));
  const sockets = new Set();
  const server = net.createServer((client) => {
    const remote = tls.connect({ host: target.host, port: target.port, servername: target.host, rejectUnauthorized: !insecure });
    sockets.add(client); sockets.add(remote);
    const done = () => { client.destroy(); remote.destroy(); sockets.delete(client); sockets.delete(remote); };
    client.on('error', done); remote.on('error', done);
    client.on('close', done); remote.on('close', done);
    client.pipe(remote); remote.pipe(client);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        localUrl: `rtmp://127.0.0.1:${port}${target.path}`,
        close: () => { for (const s of sockets) s.destroy(); server.close(); },
      });
    });
  });
}

module.exports = { openTunnel, parseRtmps };
