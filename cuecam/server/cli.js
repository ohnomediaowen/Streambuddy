#!/usr/bin/env node
'use strict';
// Headless mode:  node server/cli.js [--http 5757] [--https 5758] [--data DIR]
const { start, lanAddresses } = require('./index');

const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i > -1 ? process.argv[i + 1] : undefined; };

start({
  httpPort: Number(arg('http') || process.env.CUECAM_HTTP_PORT || 5757),
  httpsPort: Number(arg('https') || process.env.CUECAM_HTTPS_PORT || 5758),
  dataDir: arg('data') || process.env.CUECAM_DATA,
}).then((s) => {
  console.log('CueCam running');
  console.log(`  Control panel : http://127.0.0.1:${s.httpPort}/`);
  for (const ip of lanAddresses()) console.log(`  iPhone page   : https://${ip}:${s.httpsPort}/phone`);
  console.log(`  OBS sources   : http://127.0.0.1:${s.httpPort}/cam/1 ... /cam/8  (add .mjpg for a raw stream)`);
  const bye = () => s.stop().then(() => process.exit(0));
  process.on('SIGINT', bye); process.on('SIGTERM', bye);
}).catch((e) => {
  console.error(e.code === 'EADDRINUSE' ? `Port already in use (${e.port}). Is CueCam already running?` : e);
  process.exit(1);
});
