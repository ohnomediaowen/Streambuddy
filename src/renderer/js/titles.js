// Stream titles: the box you fill in before going live, and the one-time account setup that lets
// Cue Stream put that title on Twitch and YouTube. Facebook has no API for group lives any more,
// so it gets the title on the clipboard and Live Producer opened.
import { h, clear, toast } from './dom.js';
import { modal, field } from './dialogs.js';

const AUTO = { twitch: 'Twitch', youtube: 'YouTube' };
const MANUAL = {
  facebook: { label: 'Facebook', url: 'https://www.facebook.com/live/producer' },
  kick: { label: 'Kick', url: 'https://dashboard.kick.com/stream' },
  tiktok: { label: 'TikTok', url: 'https://livecenter.tiktok.com/' },
  x: { label: 'X', url: 'https://studio.x.com/' },
  instagram: { label: 'Instagram', url: 'https://www.instagram.com/' },
};

export async function titleStatus() {
  try { return await window.api.titles.status(); } catch (e) { return { twitch: {}, youtube: {} }; }
}

// Platforms of the enabled destinations on these canvases.
function platformsFor(app, keys) {
  const set = new Set();
  for (const d of app.settings.destinations) if (d.enabled !== false && d.hasKey && keys.includes(d.canvas)) set.add(d.platform);
  return [...set];
}

function rememberTitle(app, title) {
  const hist = [title, ...(app.settings.titleHistory || []).filter((t) => t !== title)].slice(0, 12);
  return window.api.saveSettings({ ...stripDest(app.settings), streamTitle: title, titleHistory: hist }).then((s) => { app.settings = s; });
}
function stripDest(s) { const { destinations, ...rest } = s; return rest; }

function report(results) {
  for (const r of results) toast(r.message, r.ok ? 'ok' : 'error', r.ok ? 4000 : 9000);
}

// Puts the saved title on every connected platform without asking (cues, iPad, Stream Deck).
export async function applySavedTitle(app, keys) {
  const title = (app.settings.streamTitle || '').trim();
  if (!title) return;
  const st = await titleStatus();
  const auto = platformsFor(app, keys).filter((p) => AUTO[p] && st[p] && st[p].connected);
  if (auto.length) report(await window.api.titles.apply(title, auto));
}

// Resolves true to go live, false if cancelled.
export function goLiveDialog(app, keys) {
  return new Promise((resolve) => {
    (async () => {
      const st = await titleStatus();
      const plats = platformsFor(app, keys);
      const draft = { title: app.settings.streamTitle || '', ask: app.settings.askTitle !== false };
      const want = {};
      const listId = 'titleHistory';
      const input = h('input', { type: 'text', value: draft.title, maxLength: 140, placeholder: 'e.g. ONRS — Episode 42', list: listId, 'aria-label': 'Stream title', onInput: (e) => { draft.title = e.target.value; count.textContent = `${draft.title.length}/100`; } });
      const count = h('span', { class: 'field-hint' }, `${draft.title.length}/100`);
      const hist = h('datalist', { id: listId }, (app.settings.titleHistory || []).map((t) => h('option', { value: t })));
      const rows = h('div', { class: 'title-rows' });
      const drawRows = (status) => {
        clear(rows);
        for (const p of plats) {
          if (AUTO[p]) {
            const s = status[p] || {};
            if (want[p] === undefined) want[p] = !!s.connected;
            rows.append(h('div', { class: 'title-row' },
              h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: !!want[p] && !!s.connected, disabled: !s.connected, onChange: (e) => { want[p] = e.target.checked; } }), h('span', null, `Set the title on ${AUTO[p]}`)),
              h('span', { class: 'muted' }, s.connected ? `Connected${s.name ? ` as ${s.name}` : ''}` : 'Not connected'),
              h('button', { class: 'btn btn-small', type: 'button', onClick: () => accountDialog(p, (ns) => drawRows(ns)) }, s.connected ? 'Change…' : 'Connect…')));
          } else if (MANUAL[p]) {
            if (want[p] === undefined) want[p] = p === 'facebook';
            rows.append(h('div', { class: 'title-row' },
              h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: !!want[p], onChange: (e) => { want[p] = e.target.checked; } }), h('span', null, `Copy the title and open ${MANUAL[p].label}`)),
              h('span', { class: 'muted' }, p === 'facebook' ? 'Facebook doesn’t let apps title group lives — paste it in Live Producer' : 'Paste it in the title box')));
          }
        }
        if (!plats.length) rows.append(h('p', { class: 'muted' }, 'No destinations are switched on for this canvas.'));
      };
      drawRows(st);
      const body = h('div', { class: 'form' },
        field('Stream title', h('div', null, input, hist, count)),
        rows,
        h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: draft.ask, onChange: (e) => { draft.ask = e.target.checked; } }),
          h('span', null, 'Ask for a title every time I go live')),
        h('p', { class: 'field-hint' }, 'When you go live from a cue, the iPad or the Deck, the last title here is used without asking.'));
      const go = async (close, setTitle) => {
        const title = draft.title.trim();
        if (setTitle && title) {
          await rememberTitle(app, title);
          const auto = plats.filter((p) => AUTO[p] && want[p]);
          const manual = plats.filter((p) => MANUAL[p] && want[p]);
          if (manual.length) {
            try { await navigator.clipboard.writeText(title); } catch (e) { /* clipboard unavailable */ }
            for (const p of manual) window.api.openExternal(MANUAL[p].url);
            toast('Title copied — paste it on ' + manual.map((p) => MANUAL[p].label).join(', '), 'info', 7000);
          }
          if (auto.length) window.api.titles.apply(title, auto).then(report);
        }
        if (draft.ask !== (app.settings.askTitle !== false)) app.settings = await window.api.saveSettings({ ...stripDest(app.settings), askTitle: draft.ask });
        close(true);
      };
      modal({
        title: keys.length > 1 ? 'Go live' : `Go live — ${keys[0]}`,
        body,
        actions: [
          { label: 'Cancel', onClick: (c) => c(null) },
          { label: 'Keep current title', onClick: (c) => go(c, false) },
          { label: 'Set title & go live', primary: true, onClick: (c) => go(c, true) },
        ],
        onClose: (r) => resolve(r === true),
      });
    })();
  });
}

// One-time setup for Twitch or YouTube. onChange(status) after connect/disconnect.
export function accountDialog(platform, onChange = () => {}) {
  (async () => {
    const st = await titleStatus();
    const s = st[platform] || {};
    const d = { clientId: s.clientId || '', secret: '' };
    const out = h('div', { class: 'acct-status', 'aria-live': 'polite' });
    const steps = platform === 'twitch' ? [
      ['Open the Twitch developer console and sign in: ', link('dev.twitch.tv/console/apps', 'https://dev.twitch.tv/console/apps'), ' › Register Your Application.'],
      ['Name it anything (e.g. “Cue Stream ONRS”). OAuth Redirect URL: ', h('code', null, 'http://localhost'), '. Category: Broadcaster Suite. ', h('b', null, 'Client Type: Public'), '.'],
      ['Click Create, then Manage, and copy the Client ID into the box below.'],
      ['Click Connect. Twitch opens in your browser with a code — check it matches the one shown here and click Authorize.'],
    ] : [
      ['Open ', link('console.cloud.google.com', 'https://console.cloud.google.com/projectcreate'), ' and create a project (any name).'],
      ['In APIs & Services › Library, find ', h('b', null, 'YouTube Data API v3'), ' and click Enable.'],
      ['In Google Auth Platform (OAuth consent screen): choose External, fill in an app name and your email. Under Audience, click ', h('b', null, 'Publish app'), ' so the sign-in doesn’t expire every 7 days.'],
      ['Under Clients, Create client › ', h('b', null, 'Desktop app'), '. Copy the Client ID and Client secret into the boxes below.'],
      ['Click Connect and approve in your browser. Google warns the app isn’t verified because it’s yours — click Advanced › Go to (your app).'],
    ];
    const body = h('div', { class: 'form' },
      h('p', null, platform === 'twitch'
        ? 'Twitch only lets apps change a channel’s title with your permission, through an app you register once (free, about 2 minutes).'
        : 'YouTube only lets apps change a broadcast’s title with your permission, through a Google project you set up once (free, about 5 minutes).'),
      h('ol', { class: 'acct-steps' }, steps.map((parts) => h('li', null, ...parts))),
      field('Client ID', h('input', { type: 'text', value: d.clientId, spellcheck: false, onInput: (e) => { d.clientId = e.target.value; } })),
      platform === 'youtube' ? field('Client secret', h('input', { type: 'password', placeholder: s.hasSecret ? '•••••••• (saved — type to replace)' : '', onInput: (e) => { d.secret = e.target.value; } })) : null,
      out);
    const setOut = (msg, kind) => { clear(out).append(h('p', { class: kind === 'error' ? 'error-text' : 'muted' }, msg)); };
    if (s.connected) setOut(`Connected${s.name ? ` as ${s.name}` : ''}.`);
    let off = null;
    const actions = [];
    if (s.connected) actions.push({ label: 'Disconnect', danger: true, onClick: async (c) => { onChange(await window.api.titles.disconnect(platform)); c(); } });
    actions.push({ label: 'Close', onClick: (c) => c() });
    actions.push({ label: s.connected ? 'Reconnect' : 'Connect', primary: true, onClick: async () => {
      try {
        const creds = { clientId: d.clientId, secret: d.secret || (s.hasSecret ? undefined : '') };
        const r = await window.api.titles.connect(platform, creds);
        if (platform === 'twitch') {
          clear(out).append(h('p', null, 'Your browser opened ', h('b', null, 'twitch.tv/activate'), '. Check the code is ', h('code', { class: 'big-code' }, r.userCode), ' and click Authorize. Waiting…'));
        } else setOut('Your browser opened Google sign-in. Approve access there. Waiting…');
      } catch (e) { setOut(String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), 'error'); }
    } });
    const m = modal({
      title: platform === 'twitch' ? 'Connect Twitch for stream titles' : 'Connect YouTube for stream titles',
      body, actions, wide: true,
      onClose: () => { if (off) off(); window.api.titles.cancel(platform); },
    });
    off = window.api.on.titlesConnected((ev) => {
      if (ev.platform !== platform) return;
      onChange(ev.status);
      if (ev.ok) { toast(`${AUTO[platform]} connected`, 'ok'); m.close(); } else setOut(ev.error, 'error');
    });
  })();
}

function link(label, url) {
  return h('a', { href: '#', onClick: (e) => { e.preventDefault(); window.api.openExternal(url); } }, label);
}

// Settings › Destinations: the "Stream titles" block.
export function titleAccountsBlock() {
  const box = h('div', { class: 'acct-block' });
  const draw = (st) => {
    clear(box).append(h('h4', null, 'Stream titles'),
      h('p', { class: 'field-hint' }, 'Connect Twitch and YouTube once and Cue Stream sets your title on them when you go live.'),
      ...Object.keys(AUTO).map((p) => {
        const s = st[p] || {};
        return h('div', { class: 'dest-row' },
          h('div', { class: 'dest-meta' }, h('strong', null, AUTO[p]), h('span', { class: 'muted' }, s.connected ? `Connected${s.name ? ` as ${s.name}` : ''}` : 'Not connected')),
          h('button', { class: 'btn', onClick: () => accountDialog(p, draw) }, s.connected ? 'Manage' : 'Connect…'));
      }));
  };
  titleStatus().then(draw);
  return box;
}
