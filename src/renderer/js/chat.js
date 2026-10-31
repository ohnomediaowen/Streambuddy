// Chat integration: one tab per platform chat (the platform's own popout chat,
// so you can read and reply after signing in once), plus a combined "All"
// feed that merges every chat in real time. Twitch is read natively over IRC;
// the others are read from their embedded chat pages.
import { h, clear, icon, toast } from './dom.js';

export const CHAT_PLATFORMS = {
  twitch: { label: 'Twitch', color: '#a970ff', ask: 'Channel name', placeholder: 'yourchannel', url: (v) => `https://www.twitch.tv/popout/${slug(v)}/chat?popout=` },
  youtube: { label: 'YouTube', color: '#ff3355', ask: 'Channel handle or live video URL', placeholder: '@yourchannel', url: null },
  kick: { label: 'Kick', color: '#53fc18', ask: 'Channel name', placeholder: 'yourchannel', url: (v) => `https://kick.com/popout/${slug(v)}/chat` },
  tiktok: { label: 'TikTok', color: '#25f4ee', ask: 'Username', placeholder: '@yourname', url: (v) => `https://www.tiktok.com/@${slug(v).replace(/^@/, '')}/live` },
  facebook: { label: 'Facebook', color: '#4c8dff', ask: 'Live video URL', placeholder: 'https://www.facebook.com/…/videos/…', url: (v) => v },
  instagram: { label: 'Instagram', color: '#ff4f9a', ask: 'Username', placeholder: 'yourname', url: (v) => `https://www.instagram.com/${slug(v).replace(/^@/, '')}/live/` },
  discord: { label: 'Discord', color: '#7b86ff', ask: 'Channel link', placeholder: 'https://discord.com/channels/123/456', url: (v) => v },
  custom: { label: 'Other chat', color: '#9aa6b8', ask: 'Chat page URL', placeholder: 'https://…', url: (v) => v },
};

function slug(v) {
  const s = String(v || '').trim();
  const m = /(?:twitch\.tv|kick\.com|tiktok\.com|instagram\.com)\/(?:popout\/)?@?([\w.-]+)/i.exec(s);
  return (m ? m[1] : s).replace(/^#/, '');
}

const CHROME_UA = navigator.userAgent.replace(/\s(Electron|stream-buddy|Stream Buddy|cue-stream|Cue Stream)\/\S+/gi, '');

// ---------- Twitch IRC (anonymous, read-only) ----------
class TwitchIrc {
  constructor(channel, onMsg, onState) {
    this.channel = slug(channel).toLowerCase();
    this.onMsg = onMsg; this.onState = onState;
    this.closed = false; this.retry = 0;
    this.connect();
  }
  connect() {
    if (this.closed || !this.channel) return;
    this.onState('connecting');
    const ws = new WebSocket('wss://irc-ws.chat.twitch.tv:443');
    this.ws = ws;
    ws.onopen = () => {
      ws.send('CAP REQ :twitch.tv/tags twitch.tv/commands');
      ws.send('PASS SCHMOOPIIE');
      ws.send(`NICK justinfan${Math.floor(10000 + Math.random() * 80000)}`);
      ws.send(`JOIN #${this.channel}`);
    };
    ws.onmessage = (e) => {
      for (const line of String(e.data).split('\r\n')) {
        if (!line) continue;
        if (line.startsWith('PING')) { ws.send(line.replace('PING', 'PONG')); continue; }
        if (/ 366 /.test(line)) { this.retry = 0; this.onState('connected'); continue; }
        const m = /^(?:@(\S+) )?:(\w+)!\S+ PRIVMSG #\S+ :(.*)$/.exec(line);
        if (!m) continue;
        const tags = Object.fromEntries((m[1] || '').split(';').map((kv) => kv.split('=')));
        let text = m[3];
        const action = /^\u0001ACTION (.*)\u0001$/.exec(text);
        if (action) text = action[1];
        this.onMsg({ author: tags['display-name'] || m[2], text, color: tags.color || '' });
      }
    };
    ws.onclose = () => {
      if (this.closed) return;
      this.onState('reconnecting');
      setTimeout(() => this.connect(), Math.min(30000, 1000 * 2 ** this.retry++));
    };
    ws.onerror = () => {};
  }
  close() { this.closed = true; try { this.ws.close(); } catch (e) { /* ignore */ } }
}

// ---------- manager ----------
export class ChatManager {
  constructor(app) {
    this.app = app;
    this.messages = [];
    this.listeners = new Set();
    this.conns = new Map(); // id -> { conf, irc, webview, state, tab }
    this.active = 'all';
  }

  get settings() { return this.app.settings.chat || { connections: [] }; }

  mount(root) {
    this.root = root;
    this.tabs = h('div', { class: 'chat-tabs', role: 'tablist' });
    this.views = h('div', { class: 'chat-views' });
    this.allView = h('div', { class: 'chat-view chat-all', role: 'tabpanel' });
    this.list = h('ol', { class: 'chat-list', 'aria-live': 'polite' });
    this.allView.append(this.list, h('p', { class: 'chat-foot muted' }, 'Reply from each platform’s tab.'));
    this.views.append(this.allView);
    root.append(h('div', { class: 'chat-head' }, h('h3', null, 'Chat'), h('span', { class: 'spacer' }),
      h('button', { class: 'icon-btn', title: 'Add a chat', 'aria-label': 'Add a chat', onClick: () => this.app.openSettings('chat') }, icon('plus', 14))), this.tabs, this.views);
    this.sync();
  }

  sync() {
    const want = new Map(this.settings.connections.map((c) => [c.id, c]));
    for (const [id, c] of this.conns) {
      const w = want.get(id);
      if (!w || w.platform !== c.conf.platform || w.channel !== c.conf.channel) this._close(id);
    }
    for (const conf of want.values()) if (!this.conns.has(conf.id)) this._open(conf);
    this.renderTabs();
    this.renderList();
  }

  _open(conf) {
    const p = CHAT_PLATFORMS[conf.platform] || CHAT_PLATFORMS.custom;
    const c = { conf, state: 'connecting', view: h('div', { class: 'chat-view', role: 'tabpanel' }) };
    this.conns.set(conf.id, c);
    this.views.append(c.view);
    const setState = (s) => { c.state = s; this.renderTabs(); };
    if (conf.platform === 'twitch') {
      c.irc = new TwitchIrc(conf.channel, (m) => this.add({ ...m, platform: 'twitch', connId: conf.id }), setState);
    }
    const load = async () => {
      let url = p.url ? p.url(conf.channel) : null;
      if (conf.platform === 'youtube') {
        const r = await window.api.chatResolveYouTube(conf.channel).catch((e) => ({ error: e.message }));
        if (!r || !r.videoId) {
          c.view.append(h('div', { class: 'chat-empty' }, h('p', null, r && r.error ? r.error : 'No live stream found for this channel yet.'), h('button', { class: 'btn btn-small', onClick: () => { clear(c.view); load(); } }, icon('refresh', 12), ' Try again')));
          setState('waiting');
          return;
        }
        url = `https://www.youtube.com/live_chat?is_popout=1&v=${r.videoId}`;
      }
      if (!url || !/^https:\/\//.test(url)) { setState('error'); c.view.append(h('p', { class: 'chat-empty' }, 'Enter a valid https:// link in Settings → Chat.')); return; }
      const wv = document.createElement('webview');
      wv.setAttribute('partition', 'persist:chat');
      wv.setAttribute('useragent', CHROME_UA);
      wv.setAttribute('allowpopups', '');
      wv.setAttribute('webpreferences', 'backgroundThrottling=no');
      wv.src = url;
      wv.addEventListener('ipc-message', (e) => {
        if (e.channel === 'chat-message' && conf.platform !== 'twitch') this.add({ ...e.args[0], platform: conf.platform, connId: conf.id });
        if (e.channel === 'chat-ready' && conf.platform !== 'twitch') setState('connected');
      });
      wv.addEventListener('did-fail-load', (e) => { if (e.errorCode !== -3) setState('error'); });
      c.webview = wv;
      c.view.append(wv);
    };
    load();
  }

  _close(id) {
    const c = this.conns.get(id);
    if (!c) return;
    if (c.irc) c.irc.close();
    c.view.remove();
    this.conns.delete(id);
    if (this.active === id) this.active = 'all';
  }

  reload(id) {
    const c = this.conns.get(id);
    if (!c) return;
    const conf = c.conf;
    this._close(id);
    this._open(conf);
    this.show(id);
  }

  add(m) {
    const msg = { ...m, time: Date.now(), id: Math.random().toString(36).slice(2) };
    this.messages.push(msg);
    if (this.messages.length > 400) this.messages.splice(0, this.messages.length - 400);
    if (this.list) {
      const nearBottom = this.allView.scrollHeight - this.allView.scrollTop - this.allView.clientHeight < 60;
      this.list.querySelectorAll('.chat-empty').forEach((e) => e.remove());
      this.list.append(this.msgEl(msg));
      while (this.list.children.length > 300) this.list.firstChild.remove();
      if (nearBottom) this.allView.scrollTop = this.allView.scrollHeight;
    }
    for (const fn of this.listeners) fn(msg);
  }

  msgEl(m) {
    const p = CHAT_PLATFORMS[m.platform] || CHAT_PLATFORMS.custom;
    return h('li', { class: 'chat-msg' },
      h('span', { class: 'chat-plat', style: { background: p.color }, title: p.label, 'aria-label': p.label }),
      h('span', { class: 'chat-author', style: { color: m.color || p.color } }, m.author),
      h('span', { class: 'chat-text' }, m.text));
  }

  renderList() {
    if (!this.list) return;
    clear(this.list);
    if (!this.settings.connections.length) {
      this.list.append(h('li', { class: 'chat-empty' },
        h('p', null, 'See every chat in one place: Twitch, YouTube, Kick, TikTok, Facebook, Instagram and Discord.'),
        h('button', { class: 'btn btn-small', onClick: () => this.app.openSettings('chat') }, icon('plus', 12), ' Connect a chat')));
      return;
    }
    for (const m of this.messages.slice(-300)) this.list.append(this.msgEl(m));
    if (!this.messages.length) this.list.append(h('li', { class: 'chat-empty muted' }, 'Waiting for messages…'));
  }

  renderTabs() {
    if (!this.tabs) return;
    clear(this.tabs);
    const mk = (id, label, color, state) => h('button', {
      role: 'tab', class: 'chat-tab', 'aria-selected': String(this.active === id), onClick: () => this.show(id),
      onContextmenu: id === 'all' ? null : (e) => { e.preventDefault(); this.reload(id); },
      title: id === 'all' ? 'All chats combined' : `${label} — ${state || ''} (right-click to reload)`,
    }, color ? h('span', { class: `chat-dot state-${state}`, style: { background: color } }) : null, label);
    this.tabs.append(mk('all', 'All'));
    for (const [id, c] of this.conns) {
      const p = CHAT_PLATFORMS[c.conf.platform] || CHAT_PLATFORMS.custom;
      this.tabs.append(mk(id, c.conf.label || p.label, p.color, c.state));
    }
    this.show(this.active, true);
  }

  show(id, silent) {
    if (id !== 'all' && !this.conns.has(id)) id = 'all';
    this.active = id;
    this.allView.classList.toggle('shown', id === 'all');
    for (const [cid, c] of this.conns) c.view.classList.toggle('shown', cid === id);
    if (!silent) this.tabs.querySelectorAll('.chat-tab').forEach((b, i) => b.setAttribute('aria-selected', String((i === 0 && id === 'all') || [...this.conns.keys()][i - 1] === id)));
  }

  onMessage(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }

  // Discord (or any webhook) go-live announcement
  async announce(destNames) {
    const s = this.settings;
    if (!s.discordWebhook || s.announce === false) return;
    const text = `${s.announceText || '🔴 I’m live now!'}${destNames.length ? `\nWatch on: ${destNames.join(', ')}` : ''}`;
    try { await window.api.chatAnnounce(s.discordWebhook, text); toast('Posted your go-live message to Discord', 'ok'); } catch (e) { toast(`Discord announcement failed: ${e.message}`, 'error'); }
  }
}
