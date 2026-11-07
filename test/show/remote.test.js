import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import dgram from 'node:dgram';
const require = createRequire(import.meta.url);
const { createRemote, commandFromPath, oscMessages } = require('../../src/main/show/remote.cjs');

const cmd = (p, v) => commandFromPath(p.split('/'), v);

test('web and OSC command paths', () => {
  assert.deepEqual(cmd('/api/go'), { type: 'go' });
  assert.deepEqual(cmd('/cueline/panic'), { type: 'stopAll', hard: true });
  assert.deepEqual(cmd('/cueline/next'), { type: 'playhead', delta: 1 });
  assert.deepEqual(cmd('/api/cue/2.5/start'), { type: 'startCueNumber', number: '2.5' });
  assert.deepEqual(cmd('/api/cue/7/standby'), { type: 'playheadToNumber', number: '7' });
  assert.deepEqual(cmd('/api/pad/A/3'), { type: 'padAt', bank: 'A', index: 3, down: true, tap: true });
  assert.deepEqual(cmd('/cueline/pad/B/1', 0), { type: 'padAt', bank: 'B', index: 1, down: false });
  assert.deepEqual(cmd('/cueline/pad/2/4/loop'), { type: 'padAt', bank: '2', index: 4, op: 'loop' });
  assert.deepEqual(cmd('/api/pads/fade'), { type: 'padFadeAll' });
  assert.deepEqual(cmd('/api/scene/2'), { type: 'scene', index: 2, to: undefined });
  assert.deepEqual(cmd('/api/scene/Just%20Chatting/program'), { type: 'scene', name: 'Just Chatting', to: 'program' });
  assert.deepEqual(cmd('/cueline/transition'), { type: 'transition' });
  assert.deepEqual(cmd('/cueline/cut'), { type: 'cut' });
  assert.deepEqual(cmd('/api/studiomode/on'), { type: 'studioMode', on: true });
  assert.deepEqual(cmd('/cueline/studiomode', 0), { type: 'studioMode', on: false });
  assert.deepEqual(cmd('/api/golive'), { type: 'goLive' });
  assert.deepEqual(cmd('/cueline/record'), { type: 'record' });
  assert.equal(cmd('/api/format-disk'), null);
  assert.equal(cmd('/api/pad/A/0'), null);
});

function osc(address, args = []) {
  const pad = (b) => Buffer.concat([b, Buffer.alloc(4 - (b.length % 4))]);
  const parts = [pad(Buffer.from(address)), pad(Buffer.from(`,${args.map((a) => (Number.isInteger(a) ? 'i' : 'f')).join('')}`))];
  for (const a of args) { const b = Buffer.alloc(4); if (Number.isInteger(a)) b.writeInt32BE(a); else b.writeFloatBE(a); parts.push(b); }
  return Buffer.concat(parts);
}

test('OSC messages and bundles decode', () => {
  assert.deepEqual(oscMessages(osc('/cueline/go')), [{ address: '/cueline/go', args: [] }]);
  assert.deepEqual(oscMessages(osc('/cueline/pad/A/1', [0])), [{ address: '/cueline/pad/A/1', args: [0] }]);
  const inner = osc('/cueline/stop', [1.5]);
  const size = Buffer.alloc(4); size.writeInt32BE(inner.length);
  const bundle = Buffer.concat([Buffer.from('#bundle\0'), Buffer.alloc(8), size, inner]);
  assert.deepEqual(oscMessages(bundle), [{ address: '/cueline/stop', args: [1.5] }]);
});

test('server: page, PIN, commands, scope, state stream and OSC', async () => {
  const got = [];
  const win = { isDestroyed: () => false, webContents: { send: (ch, a) => { if (ch === 'remote:action') got.push(a); } } };
  const r = createRemote({ rendererDir: fileURLToPath(new URL('../../src/show/', import.meta.url)), getWindow: () => win });
  r.configure({ enabled: true, port: 53980, osc: true, oscPort: 53981, pin: '4321', scope: 'both' });
  await new Promise((res) => setTimeout(res, 200));
  const base = 'http://127.0.0.1:53980';
  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Cue Stream Remote/);
  assert.equal((await fetch(`${base}/api/go`)).status, 401);
  assert.equal((await fetch(`${base}/api/go?pin=4321`)).status, 200);
  const post = await fetch(`${base}/api/action`, { method: 'POST', headers: { 'x-cueline-pin': '4321', 'content-type': 'application/json' }, body: JSON.stringify({ type: 'pauseAll' }) });
  assert.equal(post.status, 200);
  r.setState({ structure: { show: 'Test', cues: [] }, live: { playhead: null } });
  const st = await (await fetch(`${base}/api/state?pin=4321`)).json();
  assert.equal(st.structure.show, 'Test');
  // OSC
  const sock = dgram.createSocket('udp4');
  await new Promise((res) => sock.send(osc('/cueline/next'), 53981, '127.0.0.1', res));
  await new Promise((res) => setTimeout(res, 150));
  sock.close();
  // pads blocked when the remote is limited to the cue list
  r.configure({ enabled: true, port: 53980, osc: true, oscPort: 53981, pin: '4321', scope: 'list' });
  await new Promise((res) => setTimeout(res, 200));
  assert.equal((await fetch(`${base}/api/pad/A/1?pin=4321`)).status, 403);
  r.stop();
  assert.deepEqual(got.map((a) => a.type), ['go', 'pauseAll', 'playhead']);
});
