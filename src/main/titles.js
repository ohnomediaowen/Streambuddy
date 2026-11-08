// Stream titles. A stream key carries video only, so the title lives in each platform's own
// settings. Twitch and YouTube let an app set it once the account is connected:
//   Twitch  – device-code sign-in with the user's own (public) app Client ID, then PATCH /channels.
//   YouTube – desktop OAuth (loopback + PKCE) with the user's own Google client, then
//             liveBroadcasts.update on the upcoming/active broadcast.
// Facebook removed its Groups API in 2024, so no app can title a group live; the renderer opens
// Live Producer instead. Tokens are kept encrypted with the OS keychain (safeStorage).
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const TWITCH_SCOPES = 'channel:manage:broadcast';
const YT_SCOPE = 'https://www.googleapis.com/auth/youtube';

const form = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v != null)).toString();

async function jsonFetch(url, opts = {}) {
  const res = await fetch(url, opts);
  const txt = await res.text();
  let body = null;
  try { body = txt ? JSON.parse(txt) : null; } catch (e) { body = { message: txt }; }
  return { ok: res.ok, status: res.status, body };
}

function errText(r) {
  const b = r.body || {};
  if (b.error && typeof b.error === 'object') return b.error.message || JSON.stringify(b.error);
  return b.message || b.error_description || b.error || `HTTP ${r.status}`;
}

class Titles {
  constructor({ dir, safeStorage, openExternal, log = () => {} }) {
    this.file = path.join(dir, 'accounts.json');
    this.safe = safeStorage;
    this.openExternal = openExternal;
    this.log = log;
    this.data = { twitch: {}, youtube: {} };
    try { Object.assign(this.data, JSON.parse(fs.readFileSync(this.file, 'utf8'))); } catch (e) { /* first run */ }
    this.pending = {};
  }

  save() { try { fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2)); } catch (e) { this.log('accounts save: ' + e.message); } }
  enc(s) {
    if (s == null) return null;
    if (this.safe && this.safe.isEncryptionAvailable()) return { e: this.safe.encryptString(s).toString('base64') };
    return { p: s };
  }
  dec(v) {
    if (!v) return null;
    if (v.p != null) return v.p;
    try { return this.safe.decryptString(Buffer.from(v.e, 'base64')); } catch (e) { return null; }
  }

  status() {
    const t = this.data.twitch, y = this.data.youtube;
    return {
      twitch: { clientId: t.clientId || '', connected: !!t.refresh, name: t.login || '' },
      youtube: { clientId: y.clientId || '', hasSecret: !!y.secret, connected: !!y.refresh, name: y.channel || '' },
      pending: Object.keys(this.pending),
    };
  }

  disconnect(platform) {
    const keep = { clientId: this.data[platform].clientId, secret: this.data[platform].secret };
    this.data[platform] = keep;
    this.save();
    return this.status();
  }

  cancel(platform) {
    const p = this.pending[platform];
    if (p) p.cancel();
    delete this.pending[platform];
  }

  // ---------- Twitch ----------
  // Returns { userCode, uri } right away; resolves the sign-in in the background (onDone).
  async connectTwitch(clientId, onDone) {
    clientId = String(clientId || '').trim();
    if (!clientId) throw new Error('Paste your Twitch app’s Client ID first.');
    this.cancel('twitch');
    const r = await jsonFetch('https://id.twitch.tv/oauth2/device', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form({ client_id: clientId, scopes: TWITCH_SCOPES }),
    });
    if (!r.ok) throw new Error(`Twitch: ${errText(r)}. Check the Client ID and that the app’s Client Type is Public.`);
    const { device_code: deviceCode, user_code: userCode, verification_uri: uri, interval = 5, expires_in: expires = 1800 } = r.body;
    let stopped = false;
    this.pending.twitch = { cancel: () => { stopped = true; } };
    this.openExternal(uri);
    (async () => {
      const until = Date.now() + expires * 1000;
      while (!stopped && Date.now() < until) {
        await new Promise((res) => setTimeout(res, interval * 1000));
        if (stopped) return;
        const t = await jsonFetch('https://id.twitch.tv/oauth2/token', {
          method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: form({ client_id: clientId, scopes: TWITCH_SCOPES, device_code: deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }),
        }).catch((e) => ({ ok: false, body: { message: e.message } }));
        if (t.ok) {
          const u = await jsonFetch('https://api.twitch.tv/helix/users', { headers: { Authorization: `Bearer ${t.body.access_token}`, 'Client-Id': clientId } });
          const user = u.ok && u.body.data && u.body.data[0];
          this.data.twitch = { clientId, refresh: this.enc(t.body.refresh_token), userId: user ? user.id : '', login: user ? user.display_name || user.login : '' };
          this._twitchAccess = { token: t.body.access_token, until: Date.now() + (t.body.expires_in || 3600) * 1000 - 60000 };
          this.save();
          delete this.pending.twitch;
          onDone({ ok: true });
          return;
        }
        const msg = String((t.body && t.body.message) || '');
        if (/pending|slow_down/i.test(msg)) continue;
        delete this.pending.twitch;
        onDone({ ok: false, error: `Twitch sign-in failed: ${msg || 'unknown error'}` });
        return;
      }
      delete this.pending.twitch;
      if (!stopped) onDone({ ok: false, error: 'The Twitch code expired. Try again.' });
    })();
    return { userCode, uri };
  }

  async twitchToken() {
    const t = this.data.twitch;
    if (this._twitchAccess && this._twitchAccess.until > Date.now()) return this._twitchAccess.token;
    const refresh = this.dec(t.refresh);
    if (!refresh) throw new Error('Twitch isn’t connected.');
    const r = await jsonFetch('https://id.twitch.tv/oauth2/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form({ client_id: t.clientId, grant_type: 'refresh_token', refresh_token: refresh }),
    });
    if (!r.ok) { this.disconnect('twitch'); throw new Error('Twitch sign-in expired. Connect Twitch again.'); }
    // Public-client refresh tokens are single use: keep the new one.
    if (r.body.refresh_token) { t.refresh = this.enc(r.body.refresh_token); this.save(); }
    this._twitchAccess = { token: r.body.access_token, until: Date.now() + (r.body.expires_in || 3600) * 1000 - 60000 };
    return r.body.access_token;
  }

  async setTwitchTitle(title) {
    const t = this.data.twitch;
    const token = await this.twitchToken();
    const r = await jsonFetch(`https://api.twitch.tv/helix/channels?broadcaster_id=${encodeURIComponent(t.userId)}`, {
      method: 'PATCH', headers: { Authorization: `Bearer ${token}`, 'Client-Id': t.clientId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title }),
    });
    if (!r.ok) throw new Error(`Twitch: ${errText(r)}`);
    return `Twitch title set${t.login ? ` on ${t.login}` : ''}`;
  }

  // ---------- YouTube ----------
  async connectYouTube(clientId, secret, onDone) {
    clientId = String(clientId || '').trim();
    secret = secret == null ? this.dec(this.data.youtube.secret) : String(secret).trim();
    if (!clientId || !secret) throw new Error('Paste the Client ID and Client secret from your Google OAuth client.');
    this.cancel('youtube');
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const state = crypto.randomBytes(12).toString('hex');
    const server = http.createServer();
    await new Promise((res, rej) => { server.once('error', rej); server.listen(0, '127.0.0.1', res); });
    const redirect = `http://127.0.0.1:${server.address().port}`;
    const finish = (result) => {
      clearTimeout(timer);
      try { server.close(); } catch (e) { /* closed */ }
      delete this.pending.youtube;
      onDone(result);
    };
    const timer = setTimeout(() => finish({ ok: false, error: 'YouTube sign-in timed out. Try again.' }), 10 * 60 * 1000);
    this.pending.youtube = { cancel: () => { clearTimeout(timer); try { server.close(); } catch (e) { /* closed */ } } };
    server.on('request', async (req, res) => {
      const u = new URL(req.url, redirect);
      if (u.pathname !== '/') { res.writeHead(404); res.end(); return; }
      const page = (msg) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(`<!doctype html><meta charset="utf-8"><title>Cue Stream</title><body style="font:16px system-ui;background:#111;color:#eee;display:grid;place-items:center;height:90vh"><p>${msg}</p>`); };
      if (u.searchParams.get('state') !== state) { page('This sign-in link is out of date. Go back to Cue Stream and try again.'); return; }
      const code = u.searchParams.get('code');
      if (!code) { page('YouTube sign-in was cancelled. You can close this tab.'); finish({ ok: false, error: `YouTube: ${u.searchParams.get('error') || 'cancelled'}` }); return; }
      const t = await jsonFetch('https://oauth2.googleapis.com/token', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form({ code, client_id: clientId, client_secret: secret, redirect_uri: redirect, grant_type: 'authorization_code', code_verifier: verifier }),
      }).catch((e) => ({ ok: false, body: { message: e.message } }));
      if (!t.ok || !t.body.refresh_token) {
        page('YouTube sign-in failed. Go back to Cue Stream for details.');
        finish({ ok: false, error: `YouTube: ${t.ok ? 'Google sent no refresh token. Remove Cue Stream’s access at myaccount.google.com/permissions and connect again.' : errText(t)}` });
        return;
      }
      const ch = await jsonFetch('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', { headers: { Authorization: `Bearer ${t.body.access_token}` } });
      const channel = ch.ok && ch.body.items && ch.body.items[0] ? ch.body.items[0].snippet.title : '';
      this.data.youtube = { clientId, secret: this.enc(secret), refresh: this.enc(t.body.refresh_token), channel };
      this._ytAccess = { token: t.body.access_token, until: Date.now() + (t.body.expires_in || 3600) * 1000 - 60000 };
      this.save();
      page(`Connected${channel ? ` to <b>${channel.replace(/[<&]/g, '')}</b>` : ''}. You can close this tab and go back to Cue Stream.`);
      finish({ ok: true });
    });
    const auth = 'https://accounts.google.com/o/oauth2/v2/auth?' + form({
      client_id: clientId, redirect_uri: redirect, response_type: 'code', scope: YT_SCOPE,
      code_challenge: challenge, code_challenge_method: 'S256', access_type: 'offline', prompt: 'consent', state,
    });
    this.openExternal(auth);
    return { uri: auth };
  }

  async ytToken() {
    const y = this.data.youtube;
    if (this._ytAccess && this._ytAccess.until > Date.now()) return this._ytAccess.token;
    const refresh = this.dec(y.refresh);
    if (!refresh) throw new Error('YouTube isn’t connected.');
    const r = await jsonFetch('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form({ client_id: y.clientId, client_secret: this.dec(y.secret), refresh_token: refresh, grant_type: 'refresh_token' }),
    });
    if (!r.ok) {
      if (r.body && r.body.error === 'invalid_grant') { this.disconnect('youtube'); throw new Error('YouTube sign-in expired. Connect YouTube again (and set the Google app to “In production” so it stays signed in).'); }
      throw new Error(`YouTube: ${errText(r)}`);
    }
    this._ytAccess = { token: r.body.access_token, until: Date.now() + (r.body.expires_in || 3600) * 1000 - 60000 };
    return r.body.access_token;
  }

  async setYouTubeTitle(title, description) {
    const token = await this.ytToken();
    const H = { Authorization: `Bearer ${token}` };
    const list = async (status) => {
      const r = await jsonFetch(`https://www.googleapis.com/youtube/v3/liveBroadcasts?part=snippet,status&broadcastStatus=${status}&broadcastType=all&maxResults=10`, { headers: H });
      if (!r.ok) throw new Error(`YouTube: ${errText(r)}`);
      return r.body.items || [];
    };
    // The broadcast the stream key will go to: one already live, else the next upcoming one
    // (YouTube's "Stream" tab keeps a persistent upcoming broadcast for the default key).
    let items = await list('active');
    if (!items.length) items = (await list('upcoming')).sort((a, b) => String(a.snippet.scheduledStartTime).localeCompare(String(b.snippet.scheduledStartTime)));
    const b = items[0];
    if (!b) throw new Error('YouTube: no upcoming live stream found. Open YouTube Studio › Go live once so YouTube creates one, then try again.');
    const snippet = { title: title.slice(0, 100), scheduledStartTime: b.snippet.scheduledStartTime || new Date().toISOString(), description: description != null ? description : b.snippet.description || '' };
    const r = await jsonFetch('https://www.googleapis.com/youtube/v3/liveBroadcasts?part=snippet', {
      method: 'PUT', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: b.id, snippet }),
    });
    if (!r.ok) throw new Error(`YouTube: ${errText(r)}`);
    return `YouTube title set${this.data.youtube.channel ? ` on ${this.data.youtube.channel}` : ''}`;
  }

  // Sets the title everywhere asked; never throws. Returns [{ platform, ok, message }].
  async apply(title, platforms) {
    const out = [];
    for (const p of platforms) {
      try {
        if (p === 'twitch') out.push({ platform: p, ok: true, message: await this.setTwitchTitle(title) });
        else if (p === 'youtube') out.push({ platform: p, ok: true, message: await this.setYouTubeTitle(title) });
      } catch (e) {
        this.log(`title ${p}: ${e.message}`);
        out.push({ platform: p, ok: false, message: e.message });
      }
    }
    return out;
  }
}

module.exports = { Titles };
