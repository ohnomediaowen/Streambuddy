// Settings window: every app preference, grouped into sections.
import { prefs, setPref, resetPrefs, PREF_DEFAULTS } from './prefs.js';
import { formatTime, parseTime, formatDb } from './model.js';
import { midiLabel } from './midi.js';
import { KEY_ACTIONS, keyName, prettyKey, normalizeKeymap, DEFAULT_KEYMAP } from './keys.js';

const SECTIONS = [
  ['general', 'General'],
  ['playback', 'Playback'],
  ['audio', 'Audio'],
  ['video', 'Video'],
  ['pad', 'Sound pad & MIDI'],
  ['network', 'Network & backup'],
  ['remote', 'Remote, iPad & Stream Deck'],
  ['cues', 'New cues'],
  ['appearance', 'Appearance'],
  ['keyboard', 'Keyboard'],
];

export function openSettings(ctx, start = 'general') {
  const { el, openModal } = ctx;
  let section = SECTIONS.some(([k]) => k === start) ? start : 'general';
  return openModal((dlg, close) => {
    const root = el('div', 'settings');
    const nav = el('nav', 'set-nav');
    nav.append(el('h2', null, 'Settings'));
    const body = el('div', 'set-body');
    const foot = el('div', 'set-foot');
    const reset = el('button', 'btn danger', 'Reset all settings');
    reset.addEventListener('click', async () => {
      const r = await ctx.api.message({ type: 'warning', message: 'Reset all settings to their defaults?', detail: 'Your shows are not affected.', buttons: ['Reset', 'Cancel'], defaultId: 1, cancelId: 1 });
      if (r === 0) { resetPrefs(); draw(); ctx.flash('Settings reset to defaults'); }
    });
    const done = el('button', 'btn primary', 'Done');
    done.addEventListener('click', () => close(true));
    foot.append(reset, done);

    const draw = () => {
      for (const b of nav.querySelectorAll('button')) b.setAttribute('aria-selected', String(b.dataset.k === section));
      body.replaceChildren();
      BUILDERS[section](body, ctx, draw);
      body.scrollTop = 0;
    };
    for (const [k, label] of SECTIONS) {
      const b = el('button', null, label);
      b.dataset.k = k;
      b.setAttribute('role', 'tab');
      b.addEventListener('click', () => { section = k; draw(); });
      nav.append(b);
    }
    root.append(nav, body, foot);
    dlg.append(root);
    dlg.addEventListener('keydown', (e) => { if (e.key !== 'Escape') e.stopPropagation(); });
    draw();
  }, { wide: true });
}

// ---------- control helpers ----------

function h(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

let seq = 0;
function row(label, control, hint) {
  const r = h('div', 'set-row');
  const l = h('label', null, label);
  const wrap = h('div', 'ctl');
  wrap.append(control);
  const first = control.matches?.('input, select') ? control : control.querySelector?.('input, select');
  if (first) { first.id = first.id || `set${++seq}`; l.htmlFor = first.id; }
  r.append(l, wrap);
  if (hint) r.append(h('div', 'hint', hint));
  return r;
}

function group(title, ...rows) {
  const g = h('div', 'set-group');
  if (title) g.append(h('h4', null, title));
  g.append(...rows.filter(Boolean));
  return g;
}

function head(body, title, lead) {
  body.append(h('h3', null, title));
  if (lead) body.append(h('p', 'lead', lead));
}

function check(key, label) {
  const l = h('label', 'check');
  const c = h('input');
  c.type = 'checkbox';
  c.checked = !!prefs[key];
  c.addEventListener('change', () => setPref(key, c.checked));
  l.append(c, document.createTextNode(label));
  return l;
}

function choose(key, options, { numeric = false, after = null } = {}) {
  const s = h('select', 'inp');
  for (const [v, label] of options) {
    const o = h('option', null, label);
    o.value = String(v);
    s.append(o);
  }
  s.value = String(prefs[key]);
  s.addEventListener('change', () => { setPref(key, numeric ? Number(s.value) : s.value); after?.(); });
  return s;
}

function seg(key, options, after = null) {
  const g = h('div', 'seg');
  for (const [v, label] of options) {
    const b = h('button', null, label);
    b.setAttribute('aria-pressed', String(prefs[key] === v));
    b.addEventListener('click', () => {
      setPref(key, v);
      for (const x of g.children) x.setAttribute('aria-pressed', String(x === b));
      after?.();
    });
    g.append(b);
  }
  return g;
}

function time(key) {
  const i = h('input', 'inp');
  i.style.width = '110px';
  i.value = formatTime(prefs[key] || 0);
  i.addEventListener('change', () => {
    const v = parseTime(i.value);
    if (v == null) { i.value = formatTime(prefs[key] || 0); return; }
    setPref(key, v);
    i.value = formatTime(v);
  });
  return i;
}

function dots(key, options) {
  const g = h('div', 'swatches');
  for (const [v, color, label] of options) {
    const b = h('button', 'color-dot');
    b.style.background = color;
    b.title = label;
    b.setAttribute('aria-label', label);
    b.setAttribute('aria-pressed', String(prefs[key] === v));
    b.addEventListener('click', () => {
      setPref(key, v);
      for (const x of g.children) x.setAttribute('aria-pressed', String(x === b));
    });
    g.append(b);
  }
  return g;
}

function button(label, fn, cls = 'btn') {
  const b = h('button', cls, label);
  b.addEventListener('click', fn);
  return b;
}

const CONTINUE = [['none', 'Do not continue'], ['auto-continue', 'Auto-continue'], ['auto-follow', 'Auto-follow']];
const CURVES = [['scurve', 'S-curve'], ['linear', 'Linear'], ['fast-start', 'Fast start'], ['slow-start', 'Slow start']];

// ---------- sections ----------

const BUILDERS = {
  general(body) {
    head(body, 'General', 'How GO and the playhead behave.');
    body.append(group('GO',
      row('GO behaviour', seg('goMode', [['standby', 'Standby, then GO'], ['direct', 'Every press plays']]),
        'Standby, then GO: the first press highlights the next cue without playing it; every press after that plays the cue on standby and puts the following cue on standby.'),
      row('GO key', h('span', 'hint', `${(normalizeKeymap(prefs.keymap).go.map(prettyKey).join(' or ')) || 'None'}. Change it in Settings › Keyboard.`)),
      row('Ignore repeat presses for', choose('goLockout', [[0, 'Off'], [0.1, '0.1 s'], [0.25, '0.25 s'], [0.5, '0.5 s'], [1, '1 s']], { numeric: true }),
        'Protects against an accidental double GO.'),
    ));
    body.append(group('Playhead',
      row('After GO', check('selectionFollowsPlayhead', 'Select the next cue')),
      row('Selecting a cue', check('playheadFollowsSelection', 'Moves the playhead to it')),
      row('End of the list', check('wrapAtEnd', 'Go back to the first cue')),
    ));
    body.append(group('Files and safety',
      row('At launch', check('reopenLastShow', 'Reopen the last show')),
      row('Deleting cues', check('confirmDelete', 'Ask before deleting')),
    ));
  },

  playback(body) {
    head(body, 'Playback', 'Stopping, panic and the transport bar.');
    body.append(group('Stop all',
      row('Stop All fades over', time('stopAllFade'), 'Applies to the Stop all button and the Esc key.'),
      row('Panic', check('doubleEscHardStop', 'Press Esc twice to stop everything instantly')),
    ));
    body.append(group('Countdowns',
      row('Warn before a cue ends', choose('countdownWarn', [[0, 'Off'], [5, '5 seconds'], [10, '10 seconds'], [15, '15 seconds'], [20, '20 seconds'], [30, '30 seconds']], { numeric: true }),
        'The countdown in the Action column and on active cues turns amber, then red in the last few seconds.'),
    ));
    body.append(group('Transport bar',
      row('Skip back / forward by', choose('skipSeconds', [[1, '1 second'], [2, '2 seconds'], [5, '5 seconds'], [10, '10 seconds'], [15, '15 seconds'], [30, '30 seconds']], { numeric: true })),
      row('Show the transport bar', check('showTransport', 'Below the cue list')),
    ));
  },

  audio(body, ctx) {
    head(body, 'Audio and Dante', 'Where sound goes. These settings belong to this computer. A Dante Virtual Soundcard (or any multichannel interface) appears in the device lists; pick which pair of its channels each part of the show uses.');
    const devices = { list: [] };
    const deviceSelect = (key, { sameOption = false } = {}) => {
      const sel = h('select', 'inp');
      const fill = () => {
        sel.replaceChildren();
        if (sameOption) { const o = h('option', null, 'Same device as the cue list'); o.value = ''; sel.append(o); }
        const list = devices.list.length ? [...devices.list] : [{ id: 'default', label: 'System default' }];
        const cur = prefs[key];
        if (cur && !list.some((o) => o.id === cur)) list.unshift({ id: cur, label: 'Saved device (not connected)' });
        for (const d of list) { const o = h('option', null, `${d.label}${d.dante ? '  (Dante)' : ''}`); o.value = d.id; sel.append(o); }
        sel.value = cur ?? '';
      };
      fill();
      sel.addEventListener('change', () => setPref(key, sel.value));
      return { sel, fill };
    };
    const channelSelect = (key, backend) => {
      const sel = h('select', 'inp');
      sel.style.width = '150px';
      const fill = () => {
        sel.replaceChildren();
        const max = backend.maxChannels;
        for (let c = 0; c + 1 < max; c += 2) { const o = h('option', null, `Outputs ${c + 1}–${c + 2}`); o.value = String(c); sel.append(o); }
        if (max < 2) { const o = h('option', null, 'Output 1'); o.value = '0'; sel.append(o); }
        sel.value = String(Math.min(prefs[key], Math.max(0, max - 2)));
        hint.textContent = `${max} output channel${max === 1 ? '' : 's'} available on this device.`;
      };
      const hint = h('span', 'hint');
      const wrap = h('div', 'ctl');
      wrap.append(sel, hint);
      sel.addEventListener('change', () => setPref(key, Number(sel.value)));
      return { wrap, fill };
    };
    const cueDev = deviceSelect('outputDeviceId');
    const padDev = deviceSelect('padOutputDeviceId', { sameOption: true });
    const cueCh = channelSelect('outputChannelStart', ctx.audio);
    const padCh = channelSelect('padChannelStart', ctx.padAudio);
    const plDev = deviceSelect('playlistOutputDeviceId', { sameOption: true });
    const plCh = channelSelect('playlistChannelStart', ctx.plAudio);
    const refresh = async () => {
      devices.list = await ctx.refreshOutputs();
      cueDev.fill(); padDev.fill(); plDev.fill();
      setTimeout(() => { cueCh.fill(); padCh.fill(); plCh.fill(); }, 250);
    };
    refresh();
    for (const s2 of [cueDev.sel, padDev.sel, plDev.sel]) s2.addEventListener('change', () => setTimeout(() => { cueCh.fill(); padCh.fill(); plCh.fill(); }, 400));
    const devRow = h('div', 'ctl');
    devRow.append(cueDev.sel, button('Refresh', refresh));
    const vol = h('div', 'slider-row');
    const r = h('input');
    r.type = 'range'; r.min = -60; r.max = 12; r.step = 0.5; r.value = prefs.masterVolume;
    const out = h('span', 'hint', formatDb(prefs.masterVolume));
    out.style.width = '64px';
    r.addEventListener('input', () => { out.textContent = formatDb(+r.value); setPref('masterVolume', +r.value); });
    vol.append(r, out);
    body.append(group('Cue list',
      row('Output device', devRow, 'Audio cues and video sound play through this device.'),
      row('Channels', cueCh.wrap),
      row('Master volume', vol),
      row('Test', button('Play test tone', () => testTone(ctx.audio))),
    ));
    body.append(group('Memory',
      row('Stream long files', choose('streamLongFilesMB', [[0, 'Never (load everything into memory)'], [20, 'Larger than 20 MB'], [50, 'Larger than 50 MB'], [100, 'Larger than 100 MB'], [250, 'Larger than 250 MB']], { numeric: true }),
        'Long music beds play straight from disk so they use little memory. Short effects are loaded into memory for the tightest timing. AIFF files are always loaded. Applies to files loaded from now on.'),
    ));
    body.append(group('Sound pad',
      row('Output device', padDev.sel, 'The sound pad has its own audio engine, so it can use a different device or different Dante channels from the cue list.'),
      row('Channels', padCh.wrap),
      row('Test', button('Play test tone', () => testTone(ctx.padAudio))),
    ));
    body.append(group('Playlist',
      row('Output device', plDev.sel, 'Background music has its own audio engine too, so it can go to its own device or Dante channels.'),
      row('Channels', plCh.wrap),
      row('Stop all', check('playlistStopsWithStopAll', 'Esc / STOP also fades out the playlist')),
      row('Test', button('Play test tone', () => testTone(ctx.plAudio))),
    ));
    body.append(group('Dante',
      row('Setting up', h('span', 'hint', 'Install and start Dante Virtual Soundcard, set its channel count, then choose “Dante Virtual Soundcard” above. On Windows use its WDM mode. Route the channels in Dante Controller.')),
    ));
  },

  video(body, ctx, redraw) {
    head(body, 'Video', 'Where video and image cues appear. Connect a projector or second monitor, then choose it here.');
    const sel = h('select', 'inp');
    const state = h('div', 'hint');
    const fill = (displays) => {
      sel.replaceChildren();
      const auto = h('option', null, 'Automatic (a display other than this one)');
      auto.value = '';
      sel.append(auto);
      for (const d of displays) {
        const o = h('option', null, `${d.index}. ${d.label}${d.control ? ' (this screen)' : ''}${d.primary ? ', main' : ''}`);
        o.value = d.id;
        sel.append(o);
      }
      sel.value = prefs.videoDisplayId || '';
      if (sel.value !== (prefs.videoDisplayId || '')) sel.value = '';
      const st = ctx.videoState();
      state.textContent = st.open ? `Output is open on ${st.label}${st.windowed ? ' in a window' : ''}.` : 'Output is closed. It opens by itself when a video or image cue plays.';
    };
    ctx.api.videoDisplays().then(fill);
    sel.addEventListener('change', () => setPref('videoDisplayId', sel.value || null));
    const actions = h('div', 'ctl');
    actions.append(
      button('Open output', async () => { await ctx.openVideoOutput(); setTimeout(redraw, 150); }),
      button('Close output', async () => { await ctx.closeVideoOutput(); setTimeout(redraw, 150); }),
      button('Identify displays', () => ctx.identifyDisplays()),
    );
    const bg = h('input');
    bg.type = 'color';
    bg.value = prefs.videoBackground;
    bg.addEventListener('input', () => setPref('videoBackground', bg.value));
    body.append(group('Output',
      row('Output display', sel, 'Reopen the output after changing this.'),
      row('', state),
      row('Controls', actions),
      row('Window mode', check('videoWindowed', 'Show the output in a normal window (for programming on one screen)')),
      row('Open automatically', check('videoAutoOpen', 'When a video or image cue plays and the output is closed')),
      row('Background', bg, 'Shown behind and between video cues.'),
    ));
    body.append(group('Formats',
      row('Best results', h('span', 'hint', 'H.264 or HEVC in .mp4/.mov, VP9 in .webm. PNG, JPEG, WebP or GIF for images.')),
    ));
  },

  pad(body, ctx, redraw) {
    head(body, 'Sound pad & MIDI', 'The sound pad is a separate window of instant-play buttons (⌘/Ctrl+B). It plays alongside the cue list and shows as its own track on the transport bar.');
    body.append(group('Sound pad',
      row('Window', button('Show or hide the sound pad', () => ctx.api.padToggle())),
      row('Stop All', check('padStopsWithStopAll', 'The STOP button and Esc also stop the sound pad')),
      row('Pad keys', check('padKeysOnlyWhenOpen', 'Only work while the sound pad window is open')),
    ));
    const devs = h('div', 'hint');
    const showDevs = () => {
      const m = ctx.midi;
      if (!m.access) { devs.textContent = m.error ? `MIDI unavailable: ${m.error}` : 'MIDI is off.'; return; }
      const list = m.devices().filter((d) => d.state !== 'disconnected');
      devs.textContent = list.length ? list.map((d) => d.name).join(', ') : 'No MIDI controller connected.';
    };
    showDevs();
    const learnRow = (key, label) => {
      const wrap = h('div', 'ctl');
      const b = h('button', 'btn', prefs[key] ? midiLabel(prefs[key]) : 'Learn');
      const clear = h('button', 'btn', 'Clear');
      clear.disabled = !prefs[key];
      b.addEventListener('click', async () => {
        if (!ctx.midi.access && !(await ctx.midi.init())) { ctx.flash('MIDI is not available on this computer'); return; }
        b.textContent = 'Press a key on your controller…';
        b.classList.add('capture');
        ctx.midi.learn((m) => { setPref(key, m); redraw(); });
      });
      clear.addEventListener('click', () => { setPref(key, null); redraw(); });
      wrap.append(b, clear);
      return row(label, wrap);
    };
    body.append(group('MIDI',
      row('MIDI input', check('midiEnabled', 'Listen to MIDI controllers')),
      row('Connected', devs),
      learnRow('midiGo', 'GO'),
      learnRow('midiStopAll', 'Stop all'),
      learnRow('midiPauseAll', 'Pause / resume all'),
      learnRow('midiPadWindow', 'Show / hide sound pad'),
      row('', h('span', 'hint', 'Pads learn their own notes in the sound pad window (Edit › Learn MIDI). Notes and CCs both work; a CC counts as pressed at 64 and above.')),
    ));
  },

  network(body, ctx, redraw) {
    head(body, 'Network & backup', 'Link computers running Cue Stream on the same network switch. Both must run the same version and have the same show file open (copy the show folder, including its Media folder, to each computer).');
    const st = ctx.netState();
    const text = (key, ph) => {
      const i = h('input', 'inp');
      i.value = prefs[key] ?? '';
      i.placeholder = ph || '';
      i.addEventListener('change', () => setPref(key, key === 'netPort' ? Number(i.value) || 53535 : i.value.trim()));
      return i;
    };
    body.append(group('Link',
      row('Network link', check('netEnabled', 'Link with other Cue Stream computers')),
      row('Role', seg('netRole', [['peer', 'Peer'], ['main', 'Main'], ['backup', 'Backup']], redraw),
        'Peer: keystrokes on either computer fire on both. Main and Backup: the backup follows every move the main makes (GO, standby, playhead, stops, pads) and can take over if the main fails.'),
      row('This computer', text('netName', st.hostname || 'Name shown to other computers')),
      row('Link name', text('netGroup', 'show'), 'Only computers with the same link name work together.'),
    ));
    if (prefs.netRole === 'backup') {
      const actions = h('div', 'ctl');
      actions.append(
        button('Take over now', () => { ctx.takeOver(); redraw(); }, 'btn danger'),
        button('Follow the main', () => { ctx.followMain(); redraw(); }),
      );
      body.append(group('Backup',
        row('While following', check('backupMuted', 'Keep this computer silent (unmute when it takes over)')),
        row('If the main is lost', check('backupAutoTakeover', 'Take over automatically and unmute')),
        row('Manual control', actions, ctx.isTakenOver() ? 'This backup is live now.' : 'This backup is following the main.'),
      ));
    }
    if (prefs.netRole === 'peer') {
      body.append(group('Peer',
        row('Incoming keystrokes', check('netReceive', 'Act on keystrokes from other computers')),
      ));
    }
    const list = h('div', 'hint');
    if (!st.enabled) list.textContent = st.error ? `Link problem: ${st.error}` : 'The link is off.';
    else if (!st.peers.length) list.textContent = 'No other Cue Stream computers found yet.';
    else {
      list.replaceChildren(...st.peers.map((p) => {
        const d = h('div');
        const role = p.status?.role ? ` · ${p.status.role}` : '';
        const ver = p.version === ctx.info?.version ? '' : ` · different version (${p.version})`;
        const show = p.status?.hash && p.status.hash !== ctx.showHash() ? ' · different show' : '';
        d.textContent = `${p.name} (${p.address})${role}${ver}${show}`;
        return d;
      }));
    }
    body.append(group('Status',
      row('This computer', h('span', 'hint', `${(st.addresses || []).join(', ') || 'No network address'} · Cue Stream ${ctx.info?.version || ''}`)),
      row('Linked computers', list),
      row('Refresh', button('Refresh', () => redraw())),
    ));
    body.append(group('Advanced',
      row('Port', text('netPort', '53535'), 'UDP. Allow Cue Stream through the firewall when your computer asks.'),
      row('Other computers by address', text('netPeers', 'e.g. 192.168.1.20'), 'Only needed if your network blocks broadcast messages. Separate several with commas.'),
    ));
  },

  remote(body, ctx, redraw) {
    head(body, 'Remote, iPad & Stream Deck', 'Run the show from an iPad (or any phone, tablet or computer with a web browser), a Stream Deck through Bitfocus Companion, or anything that can send a web request or OSC. Remotes only send commands: all sound plays from this computer.');
    const info = ctx.remoteInfo() || {};
    const num = (key, ph) => {
      const i = h('input', 'inp');
      i.value = prefs[key] ?? '';
      i.placeholder = ph;
      i.inputMode = 'numeric';
      i.style.width = '110px';
      i.addEventListener('change', () => { const v = parseInt(i.value, 10); setPref(key, v >= 1024 && v <= 65535 ? v : PREF_DEFAULTS[key]); setTimeout(async () => { await ctx.refreshRemote(); redraw(); }, 300); });
      return i;
    };
    const pin = h('input', 'inp');
    pin.value = prefs.remotePin || '';
    pin.placeholder = 'No PIN';
    pin.maxLength = 12;
    pin.style.width = '110px';
    pin.addEventListener('change', () => setPref('remotePin', pin.value.trim()));
    // Windows: is the firewall letting the iPad in? One button fixes it (with Windows' admin prompt).
    function firewallRow() {
      const status = h('div', 'hint', 'Checking Windows Firewall…');
      const fix = button('Allow Cue Stream through the firewall', async () => {
        fix.disabled = true;
        status.textContent = 'Waiting for Windows… (click Yes on the permission prompt)';
        const r = await ctx.firewallFix();
        fix.disabled = false;
        status.textContent = r.ok ? 'Done: Cue Stream is allowed on every network. Reload the page on the iPad.' : r.error || 'That didn’t work.';
        if (r.ok) setTimeout(refresh, 800);
      });
      const out = row('Windows Firewall', h('div', null, status, fix));
      out.hidden = true;
      const refresh = async () => {
        const st = await ctx.firewallStatus();
        if (!st || !st.supported) { out.hidden = true; return; }
        out.hidden = false;
        if (st.error) { status.textContent = st.error; return; }
        const pub = (st.networks || []).filter((n) => n.category === 'Public').map((n) => n.alias || n.name);
        const blocked = (st.block || []).length > 0;
        const allowedAny = (st.allow || []).some((p) => /Any|All/.test(p)) || ((st.allow || []).join(',').match(/Public/) && (st.allow || []).join(',').match(/Private/));
        const other = (st.other || []).join(', ');
        if (other) { status.className = 'hint warn'; status.textContent = `${other} is in charge of this computer’s firewall, so the iPad can be blocked even after the button below. Open ${other} › Firewall and allow Cue Stream (or TCP port ${info.port || prefs.remotePort || 53080}) on your home network.`; return; }
        if (blocked) { status.className = 'hint warn'; status.textContent = 'Windows Firewall is BLOCKING Cue Stream (probably from Cancel on Windows’ first prompt). Remotes can’t connect until this is fixed.'; }
        else if (!allowedAny && pub.length) { status.className = 'hint warn'; status.textContent = `Your connection (${pub.join(', ')}) is a Public network, and Cue Stream isn’t allowed on Public networks, so the iPad can’t connect.`; }
        else if (!(st.allow || []).length) { status.className = 'hint warn'; status.textContent = 'Cue Stream has no firewall permission yet, so the iPad may not be able to connect.'; }
        else { status.className = 'hint'; status.textContent = 'Cue Stream is allowed through Windows Firewall.'; }
      };
      refresh();
      return out;
    }
    body.append(group('Remote control',
      row('Remotes', check('remoteEnabled', 'Let remotes control this computer')),
      row('They can control', seg('remoteScope', [['both', 'Everything'], ['list', 'Cue list only'], ['pads', 'Sound pad and playlist only']])),
      row('PIN', pin, 'Asked for once on each iPad or browser, and needed for web commands (add ?pin=… to the address). Leave empty on a private show network.'),
    ));
    if (prefs.remoteEnabled) {
      const where = h('div');
      const port = info.port || prefs.remotePort;
      if (info.error) where.append(h('div', 'hint warn', info.error));
      else if (!(info.addresses || []).length) where.append(h('div', 'hint', 'This computer has no network connection yet.'));
      for (const a of info.addresses || []) {
        const line = h('div', 'remote-url');
        const url = `http://${a.address}:${port}`;
        line.append(h('code', null, url), h('span', 'hint', ` ${a.name}`));
        const copy = button('Copy', () => { navigator.clipboard?.writeText(url); copy.textContent = 'Copied'; setTimeout(() => { copy.textContent = 'Copy'; }, 1200); });
        line.append(copy);
        where.append(line);
      }
      body.append(group('iPad',
        row('Open on the iPad', where, 'In Safari on the iPad, type one of these addresses, then Share › Add to Home Screen to get a full-screen Cue Stream remote icon. Use the address on the same network as the iPad.'),
        row('Connected now', h('span', 'hint', `${info.clients || 0} remote${info.clients === 1 ? '' : 's'}`)),
        firewallRow(),
        row('Refresh', button('Refresh', async () => { await ctx.refreshRemote(); redraw(); })),
        row('Using a cable', h('div', 'hint', 'An iPad on a cable needs a network connection over it: a Lightning (or USB-C) to Ethernet adapter into the same switch works with any iPad. A cellular iPad can also share its connection over the USB cable (Personal Hotspot on, iPad plugged into this computer); its address then appears above. Wi-Fi works too.')),
      ));
      const cmds = [
        ['GO', 'go'], ['Stop all (with fade)', 'stop'], ['Panic (instant stop)', 'panic'], ['Pause all', 'pause'], ['Resume all', 'resume'],
        ['Next / previous cue', 'next  ·  previous'], ['Back to the top', 'top'], ['Standby on cue 5', 'cue/5/standby'], ['Start cue 5 now', 'cue/5/start'],
        ['Playlist', 'playlist/play  ·  pause  ·  toggle  ·  stop  ·  next  ·  previous'], ['Playlist level (dB)', 'playlist/volume?value=-10'],
        ['Press pad 3 in bank A', 'pad/A/3'], ['Pad transport', 'pad/A/3/play  ·  /pause  ·  /stop  ·  /loop'], ['Stop / fade all pads', 'pads/stop  ·  pads/fade'],
      ];
      const table = h('div', 'remote-cmds');
      for (const [what, c] of cmds) table.append(h('span', null, what), h('code', null, `/api/${c}`), h('code', null, `/cueline/${c}`));
      const ex = (info.addresses || [])[0]?.address || '<this computer>';
      body.append(group('Stream Deck & Companion',
        row('OSC', check('oscEnabled', 'Accept OSC commands')),
        row('OSC port (UDP)', num('oscPort', '53001'), info.oscError ? info.oscError : 'Companion: add a “Generic: OSC” connection with this computer’s address and this port.'),
        row('Web port', num('remotePort', '53080'), `Companion: add a “Generic: HTTP Requests” connection with base URL http://${ex}:${port}. Stream Deck without Companion: any “open URL / web request” plugin works.`),
        row('Commands', table, 'Web: GET or POST to the first column. OSC: send the second. Pads take their bank name or number and a position counted across from the top-left (1, 2, 3…); send a value of 1 / 0 for pads set to “play while held”.'),
      ));
    }
  },

  cues(body) {
    head(body, 'New cues', 'Defaults applied when you create a cue. Existing cues are not changed.');
    body.append(group('Numbering',
      row('Auto-number', check('autoNumber', 'Give new cues the next free number')),
      row('Number increment', choose('numberStep', [[0.1, '0.1'], [0.5, '0.5'], [1, '1'], [5, '5'], [10, '10'], [100, '100']], { numeric: true })),
      row('Targets', check('autoTarget', 'New fade, start, stop and pause cues target the selected cue')),
    ));
    body.append(group('Timing',
      row('Continue', choose('defaultContinue', CONTINUE)),
      row('Pre-wait', time('defaultPreWait')),
      row('Post-wait', time('defaultPostWait')),
    ));
    body.append(group('Fade cues',
      row('Duration', time('defaultFadeDuration')),
      row('Curve', choose('defaultFadeCurve', CURVES)),
    ));
    body.append(group('Audio cues',
      row('Fade in', time('defaultAudioFadeIn'), '0 starts at full volume.'),
      row('Fade-in shape', choose('defaultAudioFadeInCurve', CURVES)),
      row('Fade out', time('defaultAudioFadeOut'), '0 plays to the end at full volume.'),
      row('Fade-out shape', choose('defaultAudioFadeOutCurve', CURVES)),
    ));
    body.append(group('Video and images',
      row('Fit', choose('defaultVideoFit', [['contain', 'Fit inside the screen'], ['cover', 'Fill the screen (crop)'], ['fill', 'Stretch'], ['none', 'Actual size']])),
      row('Fade in', time('defaultVisualFadeIn')),
      row('Fade out', time('defaultVisualFadeOut')),
      row('Images hold for', time('defaultImageDuration'), '0 holds the image until a Stop or Fade cue ends it.'),
    ));
  },

  appearance(body) {
    head(body, 'Appearance', 'Make the workspace fit your booth.');
    body.append(group('Colour',
      row('Theme', seg('theme', [['dark', 'Dark'], ['midnight', 'Midnight'], ['light', 'Light']]), 'Midnight is darkest, for blacked-out booths.'),
      row('Selection colour', dots('accent', [['blue', '#4c7acc', 'Blue'], ['green', '#2f9d63', 'Green'], ['amber', '#c98a2a', 'Amber'], ['violet', '#8b63d6', 'Violet'], ['pink', '#cc5797', 'Pink']])),
      row('GO button colour', dots('goColor', [['green', '#2fbf71', 'Green'], ['blue', '#3f86f0', 'Blue'], ['white', '#f2f4f7', 'White']])),
    ));
    body.append(group('Size',
      row('Rows', seg('density', [['compact', 'Compact'], ['comfortable', 'Comfortable'], ['large', 'Large']])),
      row('Text size', choose('fontSize', [[12, '12'], [13, '13 (default)'], [14, '14'], [15, '15'], [16, '16'], [18, '18']], { numeric: true })),
      row('GO and STOP buttons', seg('goSize', [['small', 'Small'], ['medium', 'Medium'], ['large', 'Large'], ['huge', 'Huge']])),
    ));
    body.append(group('Cue list columns',
      row('Target / file', check('showTargetColumn', 'Show')),
      row('Notes', check('showNotesColumn', 'Show')),
      row('Level', check('showLevelColumn', 'Show')),
      row('Pre-wait', check('showPreWaitColumn', 'Show')),
      row('Post-wait', check('showPostWaitColumn', 'Show')),
      row('Widths', button('Reset column widths', () => setPref('columnWidths', {})),
        'Drag the edge of a column heading to resize it; double-click the edge to reset that column. The cue list scrolls sideways when the columns are wider than the window.'),
    ));
    body.append(group('Panels',
      row('Active cues', check('showActivePanel', 'Show on the right')),
      row('Transport bar', check('showTransport', 'Show below the cue list')),
      row('Inspector', check('showInspector', 'Show at the bottom (drag its top edge to resize)')),
    ));
  },

  keyboard(body, ctx, redraw) {
    head(body, 'Keyboard', 'Choose the keys that run the show. Each action can have several keys, so a presentation clicker (usually Page Down / Page Up) can drive GO alongside the space bar. Cues and pads have their own trigger keys in their editors.');
    const km = normalizeKeymap(prefs.keymap);
    const save = (next) => { setPref('keymap', next); redraw(); };
    const rows = KEY_ACTIONS.map(([action, label]) => {
      const wrap = h('div', 'ctl');
      wrap.style.flexWrap = 'wrap';
      for (const k of km[action]) {
        const chip = h('span', 'keychip');
        chip.append(h('kbd', null, prettyKey(k)));
        const x = h('button', 'keychip-x', '×');
        x.title = `Remove ${prettyKey(k)}`;
        x.addEventListener('click', () => save({ ...km, [action]: km[action].filter((y) => y !== k) }));
        chip.append(x);
        wrap.append(chip);
      }
      const add = h('button', 'btn', 'Add key…');
      add.addEventListener('click', () => {
        add.textContent = 'Press a key… (click to cancel)';
        add.classList.add('capture');
        const onKey = (e) => {
          e.preventDefault();
          e.stopPropagation();
          const name = keyName(e);
          if (!name) { ctx.flash('That key can’t be used (⌘/Ctrl combinations belong to the menus)'); return; }
          window.removeEventListener('keydown', onKey, true);
          const next = {};
          for (const [k2] of KEY_ACTIONS) next[k2] = km[k2].filter((y) => y !== name);
          next[action] = [...next[action], name];
          const owner = ctx.triggerOwner(name);
          if (owner) ctx.flash(`${prettyKey(name)} is also the trigger key of ${owner.kind} ${owner.label}; the shortcut takes priority`);
          save(next);
        };
        window.addEventListener('keydown', onKey, true);
        add.addEventListener('click', () => { window.removeEventListener('keydown', onKey, true); redraw(); }, { once: true });
      }, { once: true });
      wrap.append(add);
      return row(label, wrap);
    });
    body.append(group('Show control', ...rows,
      row('', button('Reset keys to defaults', () => save(normalizeKeymap(DEFAULT_KEYMAP)))),
    ));
    const grid = h('div', 'shortcuts');
    for (const [a2, k] of ctx.shortcuts) grid.append(h('span', null, a2), h('kbd', null, k));
    body.append(group('Menu shortcuts', grid));
  },

};

function testTone(audio) {
  audio.unlock();
  const ctx = audio.ctx;
  const osc = ctx.createOscillator();
  const g = ctx.createGain();
  osc.frequency.value = 440;
  const t = ctx.currentTime;
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(0.2, t + 0.02);
  g.gain.setValueAtTime(0.2, t + 0.9);
  g.gain.linearRampToValueAtTime(0, t + 1);
  osc.connect(g);
  g.connect(audio.master);
  osc.start(t);
  osc.stop(t + 1.05);
}

export { PREF_DEFAULTS };
