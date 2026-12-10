import test from 'node:test';
import assert from 'node:assert/strict';
import { TimerEngine, TimerHub, hms, parseHMS, buildFrame, normalizeTimerSettings, clockParts, ST } from '../src/renderer/js/timer.js';

const clock = (t0 = 1_000_000) => { let t = t0; const now = () => t; now.adv = (ms) => { t += ms; }; return now; };

test('formats and parses time', () => {
  assert.equal(hms(65, true), '01:05');
  assert.equal(hms(3600, true), '01:00:00');
  assert.equal(hms(65, false), '00:01:05');
  assert.equal(parseHMS('90'), 90);
  assert.equal(parseHMS('5:30'), 330);
  assert.equal(parseHMS('1:02:03'), 3723);
  assert.equal(parseHMS('abc'), null);
  assert.equal(parseHMS(''), null);
  assert.equal(parseHMS('1:2:3:4'), null);
});

test('counts down, pauses, jogs, and goes into overtime', () => {
  const now = clock(); const e = new TimerEngine(now); const s = normalizeTimerSettings({});
  e.load(10); e.toggle(false);
  now.adv(4000);
  assert.equal(e.display(s).secs, 6);
  e.jog(60);                                   // +1 min while running
  assert.equal(e.display(s).secs, 66);
  e.toggle(false); now.adv(5000);              // paused: time doesn't move
  assert.equal(e.display(s).secs, 66);
  e.toggle(false); now.adv(66_000 + 3000);
  const d = e.display(s);
  assert.equal(d.label, 'OVERTIME'); assert.equal(d.state, ST.OVER); assert.equal(d.digits, '00:03');
});

test('warning colours and the second-ceiling', () => {
  const now = clock(); const e = new TimerEngine(now); const s = normalizeTimerSettings({ amber: 120, red: 30 });
  e.load(300); e.toggle(false);
  assert.equal(e.display(s).state, ST.NORMAL);
  now.adv(181_000); assert.equal(e.display(s).state, ST.AMBER);   // 119 s left
  now.adv(90_000);  assert.equal(e.display(s).state, ST.RED);     // 29 s left
  now.adv(28_500);  assert.equal(e.display(s).digits, '00:01');   // 0.5 s left still reads 00:01
});

test('stop at zero holds at 00:00 and will not restart', () => {
  const now = clock(); const hub = new TimerHub({ getSettings: () => ({ timer: { over: 'stop', set: 5 } }), saveSettings() {}, now });
  hub.reset(); hub.toggle(); now.adv(6000);
  hub.frame();
  assert.equal(hub.engine.running, false);
  assert.equal(hub.engine.display(hub.settings).digits, '00:00');
  hub.toggle(); assert.equal(hub.engine.running, false);
});

test('zero set time is a stopwatch', () => {
  const now = clock(); const e = new TimerEngine(now); const s = normalizeTimerSettings({});
  e.load(0); e.toggle(false); now.adv(75_000);
  assert.equal(e.display(s).digits, '01:15');
  assert.equal(buildFrame(e, s, '', 0, new Date(), now()).showBar, false);
});

test('presenter message flashes for 3 s then stays', () => {
  const now = clock(); const e = new TimerEngine(now); const s = normalizeTimerSettings({}); e.load(60);
  const at = (ms) => buildFrame(e, s, 'Wrap up', 0, new Date(), ms).inv;
  assert.equal(at(100), false); assert.equal(at(300), true); assert.equal(at(600), false); assert.equal(at(3100), false); assert.equal(at(3300), false);
});

test('12-hour clock', () => {
  assert.deepEqual(clockParts(new Date(2026, 0, 1, 15, 4, 7), true, true), { digits: '3:04:07', ampm: 'PM' });
  assert.deepEqual(clockParts(new Date(2026, 0, 1, 0, 4, 7), false, true), { digits: '12:04', ampm: 'AM' });
  assert.deepEqual(clockParts(new Date(2026, 0, 1, 15, 4, 7), true, false), { digits: '15:04:07', ampm: '' });
});

test('settings are filled in and clamped', () => {
  const s = normalizeTimerSettings({ presets: [1], over: 'x', mode: 'bogus', colors: { timer: '#fff' }, amber: -5 });
  assert.equal(s.presets.length, 9); assert.equal(s.presets[0], 1); assert.equal(s.over, 'count'); assert.equal(s.mode, 'timer');
  assert.equal(s.colors.timer, '#fff'); assert.ok(s.colors.red); assert.equal(s.amber, 0);
});
