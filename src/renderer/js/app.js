import { h, $, clear, keepView, icon, fmtDuration, toast, mediaUrl, hostVideo } from './dom.js';
import { AudioEngine } from './audio.js';
import { RuntimeManager, SOURCE_TYPES } from './runtime.js';
import { Compositor, CANVAS_KEYS, layerOrder, moveLayer, placeLayer } from './compositor.js';
import { CaptureController } from './capture.js';
import { PreviewEditor } from './editor.js';
import { ChatManager } from './chat.js';
import { ShowHost } from './show-host.js';
import { PhoneManager } from './phones.js';
import { TimerHub, defaultTimerSettings } from './timer.js';
import { StemRecorder } from './stems.js';
import { openTimerPanel } from './timer-ui.js';
import { goLiveDialog, applySavedTitle } from './titles.js';
import { applyAudio, monitoringOf, setMonitoring, doubledAudio, advancedAudioDialog, filtersDialog } from './audio-ui.js';
import {
  sourceProperties, transformDialog, cropDialog, destinationDialog, settingsDialog, obsImportDialog,
  confirmDialog, promptDialog, contextMenu, phonesDialog, stingerDialog, hotkeyDialog, keyCombo, modal,
} from './dialogs.js';

const L = window.SBLayout;
const LABEL = { horizontal: 'Horizontal', vertical: 'Vertical' };

// Turns FFmpeg's connection errors into what to check on each platform.
export function explainDestError(dest, msg) {
  const p = dest.platform;
  const m = String(msg || '');
  const name = dest.name || 'This destination';
  if (/rtmps|tunnel|certificate|TLS|SSL/i.test(m) && /fail|error|couldn/i.test(m)) return { text: `the secure connection to ${name} failed. Check the computer’s date and time, and that antivirus/web protection isn’t blocking Cue Stream.`, fix: 'Check server URL' };
  if (/resolve|getaddrinfo|Name or service|No such host|unreachable|timed out|Connection refused/i.test(m)) return { text: `this computer can’t reach ${name}’s server. Check the internet connection, and the server URL in its settings. A firewall or antivirus may be blocking it.`, fix: 'Check server URL' };
  if (p === 'youtube') return { text: 'YouTube didn’t accept the stream. In YouTube Studio › Go live › Stream, copy the stream key again (it changes if you pick a different stream key there) and paste it here. If this channel only just turned on live streaming, YouTube can take up to 24 hours to allow it.', fix: 'Paste new YouTube key' };
  if (p === 'facebook') return { text: 'Facebook didn’t accept the stream. Open Live Producer, choose your Page, pick Streaming software and copy the stream key again — Facebook gives a new key every time unless “Use a persistent stream key” is on. After Cue Stream connects, click Go live in Live Producer.', fix: 'Paste new Facebook key' };
  if (/Input\/output error|End of file|Broken pipe|reset by peer|403|401|Server returned 4/i.test(m)) return { text: `${name} closed the connection — usually a wrong or expired stream key.`, fix: 'Paste new key' };
  return { text: `${name} keeps dropping the connection. Check its stream key and server URL.`, fix: 'Open settings' };
}

class App {
  async init() {
    const st = await window.api.loadState();
    Object.assign(this, {
      settings: st.settings, collection: st.collection, presets: st.presets, platform: st.platform,
      version: st.version, encoders: st.encoders, ffmpegOk: st.ffmpegOk, ffmpegError: st.ffmpegError,
      screenAccess: st.screenAccess,
    });
    document.body.dataset.platform = this.platform;
    this.selectedId = null;
    this.activeCanvas = 'horizontal';
    this.status = {};
    this.liveSince = {};
    this.audio = new AudioEngine();
    this.stems = new StemRecorder({ audio: this.audio, getSources: () => (this.collection ? this.collection.sources : {}) });
    this.audio.setMonitorDevice(this.settings.monitorDeviceId);
    this.tab = 'studio';
    this.phones = new PhoneManager();
    this.showHost = new ShowHost(this);
    // The shared countdown timer (View > Countdown Timer); "Countdown timer" sources draw it.
    this.timer = new TimerHub({
      getSettings: () => this.settings,
      saveSettings: (patch) => { this.settings = { ...this.settings, ...patch }; window.api.saveSettings(patch); },
    });
    const ctx = {
      timer: this.timer,
      phones: this.phones,
      show: this.showHost,
      audio: this.audio,
      onChange: () => this.scheduleRender(),
      patchSettings: (id, patch) => { const s = this.collection.sources[id]; if (s) { s.settings = { ...s.settings, ...patch }; this.markDirty(); } },
      clearNeedsSetup: (id) => { const s = this.collection.sources[id]; if (s && s.needsSetup) { delete s.needsSetup; this.markDirty(); this.scheduleRender(); } },
      fps: () => this.compositor.fps(),
      canvasSize: (k) => this.compositor.size(k),
      chat: null,
    };
    this.chat = new ChatManager(this);
    ctx.chat = this.chat;
    this.runtimes = new RuntimeManager(ctx);
    this.compositor = new Compositor({
      getCollection: () => this.collection, getSettings: () => this.settings, runtimes: this.runtimes, markDirty: () => this.markDirty(),
      getTakes: () => this.showHost.programTakes(),
      getPreviewId: () => (this.studioMode ? this.collection.previewSceneId : null),
    });
    // Each monitor has a Preview screen (studio mode only) and a Program screen.
    this.screens = {};
    for (const k of CANVAS_KEYS) {
      const body = $(`.monitor[data-key="${k}"] .monitor-body`);
      const pv = h('div', { class: 'screen screen-pv' }, h('span', { class: 'screen-label' }, 'Preview'));
      const pg = h('div', { class: 'screen screen-pg' }, h('span', { class: 'screen-label' }, 'Program'));
      body.append(pv, pg);
      this.screens[k] = { pv, pg };
    }
    this.captures = {};
    this.editors = {};
    for (const k of CANVAS_KEYS) {
      this.captures[k] = new CaptureController({ key: k, canvas: this.compositor.canvases[k], audio: this.audio, getSettings: () => this.settings, onState: () => this.renderMonitors(), onComposited: (fn) => this.compositor.onComposited(fn) });
      this.editors[k] = new PreviewEditor({ key: k, host: this.screens[k].pg, program: this.compositor.canvases[k], app: this });
    }
    this.compositor.onFrame = () => { for (const k of CANVAS_KEYS) if (this.editors[k].drag) this.editors[k].draw(); };
    this.normalizeCollection();
    this.runtimes.sync(this.collection);
    this.compositor.start();

    window.api.on.status((s) => { this.status = s; this.renderMonitors(); this.renderControls(); });
    window.api.on.encoderExit(async (e) => {
      if (!e.unexpected) return;
      toast(`${LABEL[e.canvas]} encoder stopped: ${e.error || 'unknown error'}. Restarting…`, 'error', 7000);
      const ok = await this.captures[e.canvas].handleEncoderExit(e);
      if (!ok) toast(`${LABEL[e.canvas]} output stopped. Check Help → Show Log File.`, 'error', 10000);
    });
    window.api.on.recordingSaved((e) => {
      const name = e.file.split(/[\\/]/).pop();
      const t = h('span', null, `Recording saved: ${name} `, h('button', { class: 'link', onClick: () => window.api.showItem(e.file) }, 'Show'));
      toast(t, 'ok', 8000);
    });
    window.api.on.menu((cmd) => this.menu(cmd));

    this.bindChrome();
    this.applyStudioMode(!!this.settings.studioMode);
    this.applyVertical();
    this.showHost.mount($('#showView'));
    this.phones.onChange(() => { this.updateTally(); if (this._phonesDialog) this._phonesDialog.refresh(); });
    setInterval(() => this.updateTally(), 1000);
    setInterval(() => { if (this.tab === 'studio') this.showHost.renderBar(); }, 200);
    this.applyProgramOutputs();
    if (this.settings.phones && this.settings.phones.enabled) window.api.phones.start(this.settings.phones).catch(() => {});
    this.chat.mount($('#chatCol'));
    this.applyChatPanel();
    this.renderAll();
    this.meterLoop();
    setInterval(() => this.renderStatusbar(), 2000);
    setInterval(() => this.sampleVideoSpeed(), 1000);
    setInterval(() => this.syncMedia(), 250);
    document.addEventListener('pointerdown', () => this.audio.resume(), { once: false });
    if (!this.ffmpegOk) toast('FFmpeg could not start — streaming and recording are disabled. See Settings → Encoding.', 'error', 10000);
  }

  // ---------- model ----------
  normalizeCollection() {
    const c = this.collection;
    for (const sc of c.scenes) {
      if (!c.sources[sc.id]) c.sources[sc.id] = { id: sc.id, name: sc.name, type: 'scene', settings: {} };
      c.sources[sc.id].name = sc.name;
      sc.items = sc.items.filter((it) => c.sources[it.sourceId]);
    }
    if (!c.scenes.find((s) => s.id === c.currentSceneId)) c.currentSceneId = c.scenes[0] && c.scenes[0].id;
    // The show's sound is on the mixer from the start (it can be muted or removed like any source).
    if (!c.showAudioAdded) {
      c.showAudioAdded = true;
      if (!Object.values(c.sources).some((s) => s.type === 'show_audio')) {
        const id = L.uid('src');
        c.sources[id] = { id, name: 'Show audio', type: 'show_audio', global: true, settings: { bus: 'all' }, volume: 1, muted: false };
      }
    }
  }

  // ---------- show (cue list) ----------
  setTab(t) {
    if (this.tab === t) return;
    this.tab = t;
    document.body.classList.toggle('tab-show', t === 'show');
    document.querySelectorAll('.view-tab').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === t)));
    if (t === 'show') this.showHost.focus();
    else { if (document.activeElement && document.activeElement.id === 'showFrame') document.activeElement.blur(); for (const k of CANVAS_KEYS) this.editors[k].layout(); this.showHost.lastState = null; }
  }

  onShowReady() {
    for (const src of Object.values(this.collection.sources)) if (src.type === 'show_audio' && this.runtimes.get(src.id) && !this.runtimes.get(src.id).ready) this.runtimes.reload(src);
    this.scheduleRender();
  }

  findSourcesByName(name) {
    const n = String(name || '').trim().toLowerCase();
    return Object.values(this.collection.sources).filter((s) => s.type !== 'scene' && s.name.trim().toLowerCase() === n);
  }

  // Broadcast cues from the show. Returns an error message for the show to flash, or nothing.
  runBroadcast(cue) {
    const keys = cue.canvas === 'horizontal' ? ['horizontal'] : cue.canvas === 'vertical' ? ['vertical'] : CANVAS_KEYS;
    switch (cue.action) {
      case 'scene': {
        const sc = this.collection.scenes.find((x) => x.id === cue.sceneId) || this.collection.scenes.find((x) => x.name.trim().toLowerCase() === String(cue.scene || '').trim().toLowerCase());
        if (!sc) return cue.scene ? `No scene called “${cue.scene}”` : 'This broadcast cue has no scene chosen';
        this.switchScene(sc.id);
        return '';
      }
      case 'golive': {
        const ready = keys.filter((k) => !this.isLive(k) && this.destsFor(k).some((d) => d.enabled !== false && d.hasKey));
        if (!ready.length && !keys.some((k) => this.isLive(k))) return 'No stream destinations are set up for that canvas';
        (async () => { for (const k of ready) await this.goLive(k); })();
        return '';
      }
      case 'endlive':
        (async () => { for (const k of keys) if (this.isLive(k)) await this.stopLive(k); })();
        return '';
      case 'record':
        (async () => { for (const k of keys) if (!this.isRecording(k)) await this.toggleRecord(k); })();
        return '';
      case 'stoprecord':
        (async () => { for (const k of keys) if (this.isRecording(k)) await this.toggleRecord(k); })();
        return '';
      case 'show':
      case 'hide': {
        const srcs = this.findSourcesByName(cue.source);
        if (!srcs.length) return cue.source ? `No source called “${cue.source}”` : 'This broadcast cue has no source chosen';
        const ids = new Set(srcs.map((x) => x.id));
        const vis = cue.action === 'show';
        for (const sc of this.collection.scenes) for (const it of sc.items) {
          if (!ids.has(it.sourceId)) continue;
          if (keys.includes('horizontal') && it.h) it.h.visible = vis;
          if (keys.includes('vertical') && it.v) it.v.visible = vis;
        }
        this.commit();
        return '';
      }
      default: return 'Unknown broadcast action';
    }
  }

  // Phones get a red tally light while they're in the scene that's on air.
  updateTally() {
    const sc = this.currentScene();
    const onAir = new Set();
    const walk = (scene, depth) => {
      if (!scene || depth > 4) return;
      for (const it of scene.items) {
        const s = this.collection.sources[it.sourceId];
        if (!s) continue;
        const visible = (it.h && it.h.visible !== false) || (it.v && it.v.visible !== false);
        if (!visible) continue;
        if (s.type === 'phone' && s.settings && s.settings.phoneId) onAir.add(s.settings.phoneId);
        if (s.type === 'scene') walk(this.collection.scenes.find((x) => x.id === s.id), depth + 1);
      }
    };
    walk(sc, 0);
    for (const p of this.phones.list()) if (p.connected || p.streaming) this.phones.setTally(p.id, onAir.has(p.id));
  }

  async applyProgramOutputs() {
    const res = await this.audio.setProgramOutputs(this.settings.programOutputs || []);
    for (const o of res) if (o.error) toast(`Audio output ${o.label || ''}: ${o.error}`, o.ok ? 'info' : 'error', 8000);
  }

  currentScene() { return this.collection.scenes.find((s) => s.id === this.collection.currentSceneId); }

  // The scene being edited: the preview in studio mode, otherwise what's on program.
  editScene() {
    if (this.studioMode) {
      const pv = this.collection.scenes.find((s) => s.id === this.collection.previewSceneId);
      if (pv) return pv;
    }
    return this.currentScene();
  }

  selectedItem() {
    const sc = this.editScene();
    return sc ? sc.items.find((i) => i.id === this.selectedId) || null : null;
  }

  markDirty() {
    clearTimeout(this._saveT);
    this._saveT = setTimeout(() => window.api.saveCollection(this.collection), 500);
  }

  commit() { this.markDirty(); this.renderAll(); }

  scheduleRender() {
    if (this._rr) return;
    this._rr = requestAnimationFrame(() => { this._rr = null; this.renderSources(); this.renderMixer(); this.drawOverlays(); });
  }

  drawOverlays() { for (const k of CANVAS_KEYS) this.editors[k].draw(); }

  select(id) { this.selectedId = id; this.renderSources(); this.drawOverlays(); }

  setActiveCanvas(k) {
    if (this.activeCanvas === k) return;
    this.activeCanvas = k;
    document.querySelectorAll('.monitor').forEach((m) => m.classList.toggle('active', m.dataset.key === k));
    this.renderSources();
  }

  openSettings(tab) { settingsDialog(this, tab); }

  applyChatPanel() {
    const open = !this.settings.chat || this.settings.chat.panelOpen !== false;
    document.body.classList.toggle('chat-closed', !open);
    $('#btnChat').setAttribute('aria-pressed', String(open));
    for (const k of CANVAS_KEYS) this.editors[k].layout();
  }

  isEncoding() { return CANVAS_KEYS.some((k) => this.status[k] && this.status[k].encoding); }

  async applySettings(partial) {
    const merged = JSON.parse(JSON.stringify(this.settings));
    const deep = (a, b) => { for (const k of Object.keys(b)) { if (b[k] && typeof b[k] === 'object' && !Array.isArray(b[k])) { a[k] = a[k] || {}; deep(a[k], b[k]); } else a[k] = b[k]; } };
    deep(merged, partial);
    const { destinations, ...rest } = merged;
    this.settings = await window.api.saveSettings(rest);
    this.compositor.applySize();
    if (this.compositor._fps !== this.compositor.fps()) this.compositor.start();
    this.audio.setMonitorDevice(this.settings.monitorDeviceId);
    this.applyProgramOutputs();
    for (const k of CANVAS_KEYS) this.editors[k].layout();
    for (const src of Object.values(this.collection.sources)) if (['color', 'scene', 'chat'].includes(src.type)) this.runtimes.reload(src);
    this.chat.sync();
    this.applyChatPanel();
    this.renderAll();
  }

  async loadCollection(c, replace) {
    if (replace) await window.api.replaceCollection(c);
    for (const id of [...this.runtimes.map.keys()]) this.runtimes.remove(id);
    this.collection = c;
    this.normalizeCollection();
    this.selectedId = null;
    this.runtimes.sync(this.collection);
    this.markDirty();
    this.renderAll();
  }

  // ---------- scenes ----------
  async addScene() {
    const name = await promptDialog('New scene', `Scene ${this.collection.scenes.length + 1}`, { okLabel: 'Add scene' });
    if (!name) return;
    const id = L.uid('scene');
    this.collection.sources[id] = { id, name, type: 'scene', settings: {} };
    this.collection.scenes.push({ id, name, items: [] });
    this.pickScene(id);
    this.commit();
  }

  // sc may be a copied scene from the clipboard; the copy goes after `after` (default: sc).
  async duplicateScene(sc, after = sc) {
    const id = L.uid('scene');
    const taken = new Set(this.collection.scenes.map((x) => x.name));
    let name = `${sc.name} copy`;
    for (let n = 2; taken.has(name); n++) name = `${sc.name} copy ${n}`;
    this.collection.sources[id] = { id, name, type: 'scene', settings: {} };
    const ids = new Map();
    const items = sc.items
      .filter((it) => this.collection.sources[it.sourceId] && it.sourceId !== id)
      .map((it) => { const nid = L.uid('item'); ids.set(it.id, nid); return { ...JSON.parse(JSON.stringify(it)), id: nid }; });
    const idx = this.collection.scenes.indexOf(after);
    const copy = { id, name, items };
    if (sc.transition) copy.transition = JSON.parse(JSON.stringify(sc.transition));
    if (Array.isArray(sc.vOrder)) copy.vOrder = sc.vOrder.map((x) => ids.get(x)).filter(Boolean);
    this.collection.scenes.splice(idx < 0 ? this.collection.scenes.length : idx + 1, 0, copy);
    this.pickScene(id);
    this.commit();
    return copy;
  }

  // ---------- Edit menu in the Studio: Cut / Copy / Paste / Duplicate / Delete ----------
  // Acts on whichever panel you last worked in: the Scenes list or the Sources (canvas/list).
  studioEdit(cmd) {
    const onScenes = this.editFocus === 'scenes';
    const it = this.selectedItem();
    const sc = this.editScene();
    if (cmd === 'copy' || cmd === 'cut') {
      if (onScenes) { this.sceneClip = JSON.parse(JSON.stringify(sc)); this.clipKind = 'scene'; toast(`Copied scene “${sc.name}” — Paste adds a copy`, 'info', 2500); if (cmd === 'cut') this.removeScene(sc); }
      else if (it) { this.copyItems([it]); this.clipKind = 'source'; if (cmd === 'cut') this.removeItem(it); }
      else toast('Select a source or a scene to copy.');
      return;
    }
    if (cmd === 'paste') {
      if (this.clipKind === 'scene' && this.sceneClip) { this.duplicateScene(this.sceneClip, sc); return; }
      if (this.clip) { this.pasteItems('reference'); return; }
      toast('Nothing copied yet.');
      return;
    }
    if (cmd === 'pasteCopy') { if (this.clip) this.pasteItems('duplicate'); return; }
    if (cmd === 'duplicate') {
      if (onScenes) { this.duplicateScene(sc); return; }
      if (it) { const keep = this.clip; this.copyItems([it]); this.pasteItems('duplicate'); this.clip = keep; this.renderSources(); return; }
      this.duplicateScene(sc);
      return;
    }
    if (cmd === 'delete') {
      if (onScenes) this.removeScene(sc);
      else if (it) this.removeItem(it);
    }
  }

  async renameScene(sc) {
    const name = await promptDialog('Rename scene', sc.name);
    if (!name) return;
    sc.name = name;
    this.collection.sources[sc.id].name = name;
    this.commit();
  }

  async removeScene(sc) {
    if (this.collection.scenes.length <= 1) { toast('You need at least one scene.'); return; }
    if (!(await confirmDialog(`Delete “${sc.name}”?`, { okLabel: 'Delete scene', danger: true }))) return;
    const c = this.collection;
    c.scenes = c.scenes.filter((s) => s !== sc);
    delete c.sources[sc.id];
    for (const s of c.scenes) s.items = s.items.filter((i) => i.sourceId !== sc.id);
    if (c.currentSceneId === sc.id) c.currentSceneId = c.scenes[0].id;
    if (c.previewSceneId === sc.id) c.previewSceneId = c.currentSceneId;
    this.gcSources();
    this.commit();
  }

  moveScene(sc, dir) {
    const arr = this.collection.scenes;
    const i = arr.indexOf(sc), j = i + dir;
    if (j < 0 || j >= arr.length) return;
    [arr[i], arr[j]] = [arr[j], arr[i]];
    this.commit();
  }

  // Puts a scene on program (with the current transition, or `opts`).
  switchScene(id, opts = null) {
    if (id === this.collection.currentSceneId) return false;
    if (!this.compositor.switchScene(id, opts || this.transitionOpts())) return false;
    if (!this.studioMode) this.selectedId = null;
    this.syncMedia();
    const sc = this.currentScene();
    for (const it of sc.items) { const r = this.runtimes.get(it.sourceId); if (r) r.onActivate(); }
    this.markDirty();
    this.renderAll();
    this.updateTally();
    return true;
  }

  // Plays the videos that are on air and pauses the rest.
  syncMedia() {
    if (this.compositor && this.runtimes) this.runtimes.syncLive(this.compositor.liveSourceIds());
  }

  // A click on a scene: in studio mode it goes to preview, otherwise straight to program.
  pickScene(id) {
    if (this.studioMode) this.setPreviewScene(id);
    else this.switchScene(id);
  }

  setPreviewScene(id) {
    if (this.collection.previewSceneId === id) return;
    this.collection.previewSceneId = id;
    this.selectedId = null;
    this.markDirty();
    this.renderAll();
  }

  // Studio mode: preview goes to program. With swapping on (the default), the old program scene
  // comes back to preview, so pressing Transition again goes back and forth.
  transition(type = null) {
    if (!this.studioMode) return;
    const c = this.collection;
    const to = c.previewSceneId, from = c.currentSceneId;
    if (!to || to === from) return;
    if (!this.switchScene(to, this.transitionOpts(type))) return;
    if (this.settings.swapAfterTransition !== false) c.previewSceneId = from;
    this.markDirty();
    this.renderAll();
  }

  transitionOpts(type = null) {
    const tr = { type: 'fade', duration: 300, ...(this.settings.transition || {}) };
    if (type) tr.type = type;
    if (tr.type !== 'stinger') return tr;
    const st = this.stinger(tr.stinger);
    if (!st) return { ...tr, type: 'fade' };
    return { type: 'stinger', stinger: st };
  }

  // A stinger is a short video played over the switch; the scenes change at its transition point.
  // Its sound goes into the stream mix.
  stinger(cfg) {
    if (!cfg || !cfg.file) {
      if (!this._stingerWarned) { this._stingerWarned = true; toast('Choose a stinger video first (the Stinger… button). Using a fade until then.', 'error', 6000); }
      return null;
    }
    const st = this.loadStinger(cfg.file);
    const el = st.el;
    try { el.currentTime = 0; } catch (e) { /* not loaded yet */ }
    el.play().catch(() => {});
    const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration * 1000 : 3000;
    return { el, point: Math.max(0, cfg.point || 0), duration: dur };
  }

  loadStinger(file) {
    if (this._stinger && this._stinger.file === file) return this._stinger;
    if (this._stinger) { this._stinger.el.pause(); this._stinger.el.remove(); this._stinger.el.removeAttribute('src'); this._stinger.el.load(); }
    const el = document.createElement('video');
    el.crossOrigin = 'anonymous';
    el.preload = 'auto';
    el.playsInline = true;
    el.src = mediaUrl(file);
    hostVideo(el);
    try { this.audio.attach('__stinger', this.audio.ctx.createMediaElementSource(el)); } catch (e) { /* picture only */ }
    this._stinger = { file, el };
    return this._stinger;
  }

  // ---------- studio mode ----------
  applyStudioMode(on) {
    this.studioMode = !!on;
    document.body.classList.toggle('studio-mode', this.studioMode);
    const c = this.collection;
    if (this.studioMode && !c.scenes.some((s) => s.id === c.previewSceneId)) c.previewSceneId = c.currentSceneId;
    this.compositor.setPreview(this.studioMode);
    for (const k of CANVAS_KEYS) {
      const { pv, pg } = this.screens[k];
      if (this.studioMode) {
        this.editors[k].mount(pv, this.compositor.previewCanvases[k]);
        pg.append(this.compositor.canvases[k]);
        this.fitProgram(k);
      } else {
        this.editors[k].mount(pg, this.compositor.canvases[k]);
      }
    }
    this.selectedId = null;
    this.renderAll();
  }

  // Switches the vertical canvas off or on. Off: it is not drawn, its window goes away and the
  // horizontal canvas takes the room. It can't be switched off while it is streaming or recording.
  canvasOn(k) { return k !== 'vertical' || this.settings.verticalEnabled !== false; }

  async setVerticalEnabled(on) {
    on = !!on;
    if (!on && (this.isLive('vertical') || this.isRecording('vertical'))) { toast('Stop the vertical stream and recording first.'); return; }
    this.settings = await window.api.saveSettings({ verticalEnabled: on });
    this.applyVertical();
  }

  applyVertical() {
    const on = this.settings.verticalEnabled !== false;
    this.verticalOn = on;
    document.body.classList.toggle('no-vertical', !on);
    this.compositor.setCanvasEnabled('vertical', on);
    const b = $('#btnVertical');
    b.setAttribute('aria-pressed', String(on));
    b.textContent = on ? 'Vertical: on' : 'Vertical: off';
    if (!on && this.activeCanvas === 'vertical') this.setActiveCanvas('horizontal');
    // The screens changed size: let the editors and the studio-mode screens refit.
    requestAnimationFrame(() => { for (const k of CANVAS_KEYS) { this.editors[k].layout(); this.fitProgram(k); } this.renderAll(); });
  }

  async setStudioMode(on) {
    this.settings = await window.api.saveSettings({ studioMode: !!on });
    this.applyStudioMode(on);
  }

  // In studio mode the program canvas sits in its own screen, scaled to fit like the editor's.
  fitProgram(k) {
    if (!this.studioMode) return;
    const host = this.screens[k].pg;
    const c = this.compositor.canvases[k];
    const r = host.getBoundingClientRect();
    const s = Math.min(r.width / c.width, r.height / c.height);
    const w = Math.max(1, Math.floor(c.width * s)), hh = Math.max(1, Math.floor(c.height * s));
    Object.assign(c.style, { width: `${w}px`, height: `${hh}px`, left: `${Math.floor((r.width - w) / 2)}px`, top: `${Math.floor((r.height - hh) / 2)}px` });
  }

  async saveTransition(patch) {
    const tr = { type: 'fade', duration: 300, ...(this.settings.transition || {}), ...patch };
    this.settings = await window.api.saveSettings({ transition: tr });
    if (tr.type === 'stinger' && tr.stinger && tr.stinger.file) this.loadStinger(tr.stinger.file); // ready before it's needed
    this.renderSwitcher();
  }

  bindSwitcher() {
    const types = [['cut', 'Cut'], ['fade', 'Fade'], ['fade_color', 'Fade to black'], ['slide', 'Slide'], ['wipe', 'Wipe'], ['stinger', 'Stinger']];
    const sel = $('#transType');
    for (const [v, l] of types) sel.append(h('option', { value: v }, l));
    sel.addEventListener('change', () => this.saveTransition({ type: sel.value }));
    $('#transDur').addEventListener('change', (e) => { const v = Math.max(50, Math.min(10000, parseInt(e.target.value, 10) || 300)); this.saveTransition({ duration: v }); });
    $('#btnStinger').addEventListener('click', async () => {
      const r = await stingerDialog((this.settings.transition || {}).stinger || {});
      if (r) this.saveTransition({ stinger: r });
    });
    $('#btnStudio').addEventListener('click', () => this.setStudioMode(!this.studioMode));
    $('#btnVertical').addEventListener('click', () => this.setVerticalEnabled(!this.verticalOn));
    $('#btnVertical').addEventListener('mousedown', (e) => e.preventDefault());
    $('#btnTransition').addEventListener('click', () => this.transition());
    $('#btnCut').addEventListener('click', () => this.transition('cut'));
    // Switcher buttons don't take keyboard focus, so Enter / Shift+Enter keep meaning Transition / Cut.
    for (const id of ['#btnTransition', '#btnCut', '#btnStudio']) $(id).addEventListener('mousedown', (e) => e.preventDefault());
    for (const k of CANVAS_KEYS) new ResizeObserver(() => this.fitProgram(k)).observe(this.screens[k].pg);
  }

  renderSwitcher() {
    const tr = { type: 'fade', duration: 300, ...(this.settings.transition || {}) };
    $('#transType').value = tr.type;
    const dur = $('#transDur');
    if (document.activeElement !== dur) dur.value = tr.duration;
    dur.parentElement.hidden = tr.type === 'cut' || tr.type === 'stinger';
    $('#btnStinger').hidden = tr.type !== 'stinger';
    $('#btnStinger').textContent = tr.stinger && tr.stinger.file ? `Stinger: ${tr.stinger.file.split(/[\\/]/).pop()}` : 'Choose stinger…';
    const b = $('#btnStudio');
    b.setAttribute('aria-pressed', String(!!this.studioMode));
    b.classList.toggle('on', !!this.studioMode);
    const same = this.collection.previewSceneId === this.collection.currentSceneId;
    $('#btnTransition').disabled = same;
    $('#btnCut').disabled = same;
  }

  // ---------- iPad remote: scenes ----------
  remoteStudioState() {
    const c = this.collection;
    const tr = { type: 'fade', duration: 300, ...(this.settings.transition || {}) };
    return {
      scenes: c.scenes.map((s) => ({ id: s.id, name: s.name, hotkey: s.hotkey || '' })),
      program: c.currentSceneId,
      preview: this.studioMode ? c.previewSceneId : null,
      studioMode: !!this.studioMode,
      transition: { type: tr.type, duration: tr.duration },
      transitioning: this.compositor.transitioning,
      live: { horizontal: this.isLive('horizontal'), vertical: this.isLive('vertical') },
      recording: CANVAS_KEYS.some((k) => this.isRecording(k)),
    };
  }

  remoteStudioAction(a) {
    const c = this.collection;
    const find = () => (a.id ? c.scenes.find((s) => s.id === a.id)
      : a.index ? c.scenes[a.index - 1]
      : a.name ? c.scenes.find((s) => s.name.toLowerCase() === String(a.name).toLowerCase()) : null);
    switch (a.type) {
      case 'scene': {
        const sc = find();
        if (!sc) { toast(`Remote: no scene ${a.name || a.index || ''}`, 'error'); return; }
        if (a.to === 'program' && this.studioMode) { this.setPreviewScene(sc.id); this.transition(); } else if (a.to === 'program') this.switchScene(sc.id);
        else this.pickScene(sc.id);
        return;
      }
      case 'transition': if (this.studioMode) this.transition(); return;
      case 'cut': if (this.studioMode) this.transition('cut'); return;
      case 'studioMode': this.setStudioMode(typeof a.on === 'boolean' ? a.on : !this.studioMode); return;
      case 'goLive': this.goLiveAll(); return;
      case 'record': this.recordAll(); return;
      case 'transitionType':
        if (['cut', 'fade', 'fade_color', 'slide', 'wipe', 'stinger'].includes(a.value)) this.saveTransition({ type: a.value });
        return;
      default:
    }
  }

  // While a remote is connected, send it small snapshots of program and preview, four a second.
  setRemoteClients(n) {
    clearInterval(this.remoteFrameTimer);
    this.remoteFrameTimer = null;
    if (!(n > 0) || !window.cueline || !window.cueline.remoteFrame) return;
    const shot = async (kind, canvas) => {
      if (!canvas) { window.cueline.remoteFrame(kind, null); return; }
      if (!this.remoteShot) this.remoteShot = document.createElement('canvas');
      const c = this.remoteShot;
      const w = 480, hh = Math.round((480 * canvas.height) / canvas.width);
      if (c.width !== w || c.height !== hh) { c.width = w; c.height = hh; }
      c.getContext('2d').drawImage(canvas, 0, 0, w, hh);
      const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.72));
      if (blob) window.cueline.remoteFrame(kind, new Uint8Array(await blob.arrayBuffer()));
    };
    let busy = false;
    this.remoteFrameTimer = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        await shot('program', this.compositor.canvases.horizontal);
        await shot('preview', this.studioMode && this.compositor.previewCanvases ? this.compositor.previewCanvases.horizontal : null);
      } catch (e) { /* skip a frame */ } finally { busy = false; }
    }, 250);
  }

  async setSceneHotkey(sc) {
    const combo = await hotkeyDialog(`Hotkey for “${sc.name}”`, sc.hotkey || '');
    if (combo === null) return;
    for (const other of this.collection.scenes) if (other !== sc && other.hotkey === combo && combo) other.hotkey = '';
    sc.hotkey = combo;
    this.commit();
  }

  // ---------- sources / items ----------
  gcSources() {
    const used = new Set();
    for (const s of this.collection.scenes) for (const it of s.items) used.add(it.sourceId);
    for (const [id, src] of Object.entries(this.collection.sources)) {
      if (src.type === 'scene' || src.global || used.has(id)) continue;
      delete this.collection.sources[id];
      this.runtimes.remove(id);
    }
  }

  addSourceMenu(x, y) {
    const types = ['camera', 'phone', 'cuecam', 'screen', 'audio_in', 'audio_out', '-', 'show_video', 'show_audio', '-', 'image', 'media', 'timer', 'text', 'color', 'browser', 'chat', 'scene'];
    const items = types.map((t) => (t === '-' ? '-' : { label: SOURCE_TYPES[t].label, action: () => this.addSource(t) }));
    const existing = Object.values(this.collection.sources).filter((s) => s.type !== 'scene' && s.type !== 'unsupported');
    if (existing.length) {
      items.push('-');
      items.push({ label: 'Add an existing source…', action: () => this.addExistingMenu(x, y, existing) });
    }
    contextMenu(x, y, items);
  }

  addExistingMenu(x, y, list) {
    const sc = this.editScene();
    contextMenu(x, y, list.map((s) => ({ label: s.name, disabled: sc.items.some((i) => i.sourceId === s.id), action: () => this.placeItem(s) })));
  }

  async addSource(type) {
    if (type === 'scene') {
      const sc = this.editScene();
      const others = this.collection.scenes.filter((s) => s.id !== sc.id);
      if (!others.length) { toast('Create another scene first, then add it here as a layer.'); return; }
      const r = this.$addBtn.getBoundingClientRect();
      contextMenu(r.left, r.bottom, others.map((s) => ({ label: s.name, action: () => this.placeItem(this.collection.sources[s.id]) })));
      return;
    }
    const base = { id: L.uid('src'), name: this.uniqueName(SOURCE_TYPES[type].label.replace(/ \(.*\)$/, '')), type, settings: {}, volume: 1, muted: false };
    if (type === 'text') base.settings = { text: 'Your text here', font: 'Arial', size: 96, color: 'rgba(255, 255, 255, 1)', outline: true, outlineColor: '#000000', outlineSize: 4 };
    if (type === 'color') base.settings = { color: 'rgba(32, 40, 56, 1)' };
    if (type === 'browser') base.settings = { url: '', width: 800, height: 600, fps: 30 };
    if (type === 'media') base.settings = { loop: true, restartOnActivate: true };
    if (type === 'timer') base.settings = { width: 1920, height: 1080 };
    if (type === 'chat') base.settings = { width: 520, height: 720, size: 30, maxMessages: 12, background: 'rgba(10, 14, 20, 0.55)', showPlatform: true, fadeAfter: 0 };
    if (type === 'audio_in' || type === 'audio_out') base.global = false;
    if (type === 'show_audio') { base.global = true; base.settings = { bus: 'all' }; }
    if (type === 'phone') base.settings = { useAudio: true };
    if (type === 'cuecam') base.settings = { slot: 1, port: 5757 };
    const draft = await sourceProperties(this, base, { isNew: true });
    if (!draft) return;
    this.collection.sources[draft.id] = draft;
    this.runtimes.ensure(draft);
    this.placeItem(draft);
  }

  uniqueName(base) {
    const names = new Set(Object.values(this.collection.sources).map((s) => s.name));
    if (!names.has(base)) return base;
    let i = 2;
    while (names.has(`${base} ${i}`)) i++;
    return `${base} ${i}`;
  }

  placeItem(src) {
    const sc = this.editScene();
    const nat = this.compositor.sourceNative(src);
    const H = this.compositor.size('horizontal'), V = this.compositor.size('vertical');
    const item = { id: L.uid('item'), sourceId: src.id, locked: false };
    if (nat) {
      item.h = L.defaultTransform(H, nat);
      item.v = L.defaultTransform(V, nat);
    } else {
      // size unknown until the source loads: centre at natural size, capped to canvas
      item.h = { x: 0, y: 0, w: 0, h: 0, rot: 0, visible: true, crop: { l: 0, t: 0, r: 0, b: 0 }, fit: 'stretch', pending: { sx: 1, sy: 1, align: 0, px: H.width / 2, py: H.height / 2 }, autoFit: true };
      item.v = { x: 0, y: 0, w: 0, h: 0, rot: 0, visible: true, crop: { l: 0, t: 0, r: 0, b: 0 }, fit: 'stretch', pending: { sx: 1, sy: 1, align: 0, px: V.width / 2, py: V.height / 2 }, autoFit: true };
    }
    if (!SOURCE_TYPES[src.type].video) { item.h.visible = true; item.v.visible = true; }
    sc.items.push(item);
    this.selectedId = item.id;
    this.commit();
  }

  addPhoneSource(p) {
    let src = Object.values(this.collection.sources).find((x) => x.type === 'phone' && x.settings && x.settings.phoneId === p.id);
    if (!src) {
      src = { id: L.uid('src'), name: this.uniqueName(p.name || 'Phone camera'), type: 'phone', settings: { phoneId: p.id, phoneName: p.name, useAudio: true }, volume: 1, muted: false };
      this.collection.sources[src.id] = src;
      this.runtimes.ensure(src);
    }
    if (this.editScene().items.some((i) => i.sourceId === src.id)) { toast(`${src.name} is already in this scene.`); return; }
    this.placeItem(src);
  }

  async openItemProperties(item) {
    const src = this.collection.sources[item.sourceId];
    if (!src) return;
    if (src.type === 'scene') { this.pickScene(src.id); return; }
    const draft = await sourceProperties(this, src);
    if (!draft) return;
    const reload = JSON.stringify(draft.settings) !== JSON.stringify(src.settings);
    Object.assign(src, draft);
    if (reload) { delete src.needsSetup; this.runtimes.reload(src); }
    this.commit();
  }

  async removeItem(item) {
    const sc = this.editScene();
    sc.items = sc.items.filter((i) => i !== item);
    if (Array.isArray(sc.vOrder)) sc.vOrder = sc.vOrder.filter((x) => x !== item.id);
    if (this.selectedId === item.id) this.selectedId = null;
    this.gcSources();
    this.commit();
  }

  // Layer order is per canvas: moving on the vertical canvas leaves the horizontal one alone and
  // vice versa (once the vertical has its own order).
  moveItem(item, dir, key = this.activeCanvas) {
    if (moveLayer(this.editScene(), item, dir, key)) this.commit();
  }

  // Vertical canvas: give it its own order (a copy of horizontal) or drop it to follow horizontal.
  setIndependentOrder(on) {
    const sc = this.editScene();
    if (on) sc.vOrder = layerOrder(sc, 'vertical').map((it) => it.id);
    else delete sc.vOrder;
    this.commit();
  }

  // ---------- pop-out program monitor ----------
  // A separate window with the horizontal program (what's going out, transitions and video pads
  // included). Put it on another screen; double-click or F11 for full screen, Esc to leave it.
  popoutProgram() {
    const pw = this.popout;
    if (pw && !pw.closed) { pw.focus(); return; }
    const w = window.open('about:blank', 'cs-program', 'width=960,height=540');
    if (!w) { toast('Couldn’t open the program window.', 'error'); return; }
    this.popout = w;
    const setup = () => {
      const d = w.document;
      d.title = 'Cue Stream — Program';
      d.head.append(Object.assign(d.createElement('style'), { textContent: 'html,body{margin:0;height:100%;background:#000;overflow:hidden;cursor:none}body:hover{cursor:default}canvas{position:absolute;inset:0;width:100%;height:100%;object-fit:contain;display:block}.tip{position:absolute;left:50%;bottom:16px;transform:translateX(-50%);font:13px system-ui,sans-serif;color:#ccc;background:rgba(0,0,0,.6);padding:6px 12px;border-radius:6px;transition:opacity .6s;pointer-events:none}' }));
      const c = d.createElement('canvas');
      const tip = Object.assign(d.createElement('div'), { className: 'tip', textContent: 'Double-click for full screen' });
      d.body.append(c, tip);
      setTimeout(() => { tip.style.opacity = '0'; }, 3000);
      const g = c.getContext('2d', { alpha: false });
      const prog = this.compositor.canvases.horizontal;
      const full = () => { if (d.fullscreenElement) d.exitFullscreen(); else d.documentElement.requestFullscreen().catch(() => {}); };
      d.addEventListener('dblclick', full);
      d.addEventListener('keydown', (e) => { if (e.key === 'F11' || (e.key === 'f' && !e.ctrlKey && !e.metaKey)) { e.preventDefault(); full(); } });
      const off = this.compositor.onComposited(() => {
        if (w.closed) { off(); this.popout = null; return; }
        if (c.width !== prog.width || c.height !== prog.height) { c.width = prog.width; c.height = prog.height; }
        g.drawImage(prog, 0, 0);
      });
      w.addEventListener('beforeunload', () => { off(); this.popout = null; });
    };
    if (w.document && w.document.readyState === 'complete') setup();
    else w.addEventListener('load', setup, { once: true });
  }

  // ---------- copy sources between scenes ----------
  copyItems(items) {
    const list = (items || []).filter(Boolean);
    if (!list.length) return;
    this.clip = list.map((it) => JSON.parse(JSON.stringify(it)));
    this.clipKind = 'source';
    toast(list.length === 1 ? `Copied ${this.collection.sources[list[0].sourceId]?.name || 'source'} — pick a scene and Paste` : `Copied ${list.length} sources`, 'info', 2500);
    this.renderSources();
  }

  // mode 'reference': the same source (one camera, one text — edit it once, changes everywhere).
  // mode 'duplicate': an independent copy of the source with its own settings.
  // Position and size on both canvases come along either way.
  pasteItems(mode = 'reference', scene = this.editScene()) {
    if (!this.clip || !this.clip.length || !scene) return 0;
    let n = 0, skipped = 0, last = null;
    for (const it of this.clip) {
      const src = this.collection.sources[it.sourceId];
      if (!src) continue;
      if (src.type === 'scene' && src.id === scene.id) { skipped++; continue; }
      let useSrc = src;
      if (mode === 'duplicate' && src.type !== 'scene') {
        useSrc = { ...JSON.parse(JSON.stringify(src)), id: L.uid('src'), name: this.uniqueName(src.name) };
        delete useSrc.needsSetup;
        this.collection.sources[useSrc.id] = useSrc;
        this.runtimes.ensure(useSrc);
      } else if (scene.items.some((x) => x.sourceId === src.id)) { skipped++; continue; }
      const item = { ...JSON.parse(JSON.stringify(it)), id: L.uid('item'), sourceId: useSrc.id };
      scene.items.push(item);
      if (Array.isArray(scene.vOrder)) scene.vOrder.push(item.id);
      last = item; n++;
    }
    if (scene === this.editScene() && last) this.selectedId = last.id;
    if (n) this.commit();
    if (skipped && mode === 'reference') toast(`${skipped} already in “${scene.name}” — use Paste as a copy to add another`, 'info', 5000);
    return n;
  }

  copyToScenesDialog(item) {
    const src = this.collection.sources[item.sourceId];
    const here = this.editScene();
    const others = this.collection.scenes.filter((sc) => sc !== here && !(src.type === 'scene' && sc.id === src.id));
    if (!others.length) { toast('Make another scene first.'); return; }
    const pick = new Set();
    let mode = 'reference';
    const body = h('div', { class: 'form' },
      h('p', null, `Add ${src.name} to:`),
      h('div', { class: 'scene-picks' }, others.map((sc) => h('label', { class: 'check' },
        h('input', { type: 'checkbox', onChange: (e) => { if (e.target.checked) pick.add(sc); else pick.delete(sc); } }), h('span', null, sc.name)))),
      h('fieldset', { class: 'radio-set' }, h('legend', null, 'As'),
        h('label', { class: 'check' }, h('input', { type: 'radio', name: 'copyMode', checked: true, onChange: () => { mode = 'reference'; } }), h('span', null, 'The same source — change it once, it changes in every scene')),
        h('label', { class: 'check' }, h('input', { type: 'radio', name: 'copyMode', onChange: () => { mode = 'duplicate'; } }), h('span', null, 'A separate copy — edit each one on its own'))),
      h('p', { class: 'field-hint' }, 'Its position and size on both canvases come along.'));
    modal({
      title: `Copy ${src.name} to other scenes`, body,
      actions: [
        { label: 'Cancel', onClick: (c) => c() },
        { label: 'Copy', primary: true, onClick: (c) => {
          const keep = this.clip;
          this.clip = [JSON.parse(JSON.stringify(item))];
          let n = 0;
          for (const sc of pick) n += this.pasteItems(mode, sc);
          this.clip = keep;
          if (n) toast(`Added to ${n} scene${n === 1 ? '' : 's'}`, 'ok');
          c();
        } },
      ],
    });
  }

  setItemBox(item, key, mode) {
    const t = this.compositor.transform(item, key);
    if (!t) return;
    const C = this.compositor.size(key);
    const src = this.collection.sources[item.sourceId];
    const nat = this.compositor.sourceNative(src);
    if (mode === 'fit' || mode === 'fill') { Object.assign(t, { x: 0, y: 0, w: C.width, h: C.height, fit: mode === 'fit' ? 'contain' : 'cover', rot: 0 }); }
    if (mode === 'stretch') Object.assign(t, { x: 0, y: 0, w: C.width, h: C.height, fit: 'stretch', rot: 0 });
    if (mode === 'center') { t.x = (C.width - t.w) / 2; t.y = (C.height - t.h) / 2; }
    if (mode === 'centerH') t.x = (C.width - t.w) / 2;
    if (mode === 'reset' && nat) Object.assign(t, L.defaultTransform(C, nat), { visible: t.visible });
    this.commit();
  }

  copyLayout(item, toKey) {
    const fromKey = toKey === 'vertical' ? 'horizontal' : 'vertical';
    const t = this.compositor.transform(item, fromKey);
    if (!t) return;
    if (toKey === 'vertical') item.v = L.deriveVertical(t, this.compositor.size('horizontal'), this.compositor.size('vertical'));
    else {
      const H = this.compositor.size('horizontal'), V = this.compositor.size('vertical');
      const s = Math.min(H.width / V.width, H.height / V.height);
      item.h = { ...t, crop: { ...t.crop }, x: t.x * s + (H.width - V.width * s) / 2, y: t.y * s, w: t.w * s, h: t.h * s };
    }
    this.commit();
  }

  itemContextMenu(item, x, y, key, layers = null) {
    key = key || this.activeCanvas;
    const src = this.collection.sources[item.sourceId];
    const isVisual = SOURCE_TYPES[src.type] && SOURCE_TYPES[src.type].video;
    // Layers under the pointer (top first), so a buried item can be selected and then dragged.
    const pick = layers ? [
      ...layers.map((it) => {
        const s = this.collection.sources[it.sourceId];
        return { label: `${it.id === item.id ? '✓ ' : '\u2003'}Select ${s ? s.name : 'item'}${it.locked ? ' (locked)' : ''}`, action: () => this.select(it.id) };
      }),
      '-',
    ] : [];
    contextMenu(x, y, [
      ...pick,
      { label: src.type === 'scene' ? 'Open scene' : 'Properties…', action: () => this.openItemProperties(item) },
      { label: 'Rename…', action: async () => { const n = await promptDialog('Rename source', src.name); if (n) { src.name = n; this.commit(); } } },
      '-',
      { label: `Fit to ${key} canvas`, disabled: !isVisual, action: () => this.setItemBox(item, key, 'fit') },
      { label: `Fill ${key} canvas`, disabled: !isVisual, action: () => this.setItemBox(item, key, 'fill') },
      { label: 'Center', disabled: !isVisual, action: () => this.setItemBox(item, key, 'center') },
      { label: 'Reset size', disabled: !isVisual, action: () => this.setItemBox(item, key, 'reset') },
      { label: `Edit ${key} transform…`, disabled: !isVisual, action: () => transformDialog(this, item, key) },
      { label: 'Crop…', disabled: !isVisual, action: () => cropDialog(this, item, key) },
      key === 'vertical'
        ? { label: 'Copy layout from horizontal', disabled: !isVisual, action: () => this.copyLayout(item, 'vertical') }
        : { label: 'Copy layout from vertical', disabled: !isVisual, action: () => this.copyLayout(item, 'horizontal') },
      '-',
      { label: `Bring to front (${key})`, action: () => this.moveItem(item, 'top', key) },
      { label: `Bring forward (${key})`, action: () => this.moveItem(item, 1, key) },
      { label: `Send backward (${key})`, action: () => this.moveItem(item, -1, key) },
      { label: `Send to back (${key})`, action: () => this.moveItem(item, 'bottom', key) },
      key === 'vertical' && Array.isArray(this.editScene().vOrder)
        ? { label: 'Use the horizontal layer order', action: () => this.setIndependentOrder(false) }
        : null,
      '-',
      { label: 'Copy', action: () => this.copyItems([item]) },
      { label: 'Duplicate', action: () => { this.selectedId = item.id; this.editFocus = 'sources'; this.studioEdit('duplicate'); } },
      { label: 'Paste', disabled: !this.clip, action: () => this.pasteItems('reference') },
      { label: 'Paste as a copy', disabled: !this.clip, action: () => this.pasteItems('duplicate') },
      { label: 'Copy to other scenes…', action: () => this.copyToScenesDialog(item) },
      { label: item.locked ? 'Unlock' : 'Lock', action: () => { item.locked = !item.locked; this.commit(); } },
      '-',
      { label: 'Remove from scene', action: () => this.removeItem(item) },
    ]);
  }

  // ---------- going live ----------
  destsFor(key) { return this.settings.destinations.filter((d) => d.canvas === key); }

  // opts.ask: show the title box first (Go live buttons). From cues, the iPad and the Deck the
  // saved title is applied without asking. opts.titled: the caller already handled the title.
  async goLive(key, opts = {}) {
    if (!this.ffmpegOk) { toast('FFmpeg is unavailable, so streaming is disabled.', 'error'); return; }
    const enabled = this.destsFor(key).filter((d) => d.enabled !== false && d.hasKey);
    if (!enabled.length) {
      toast(`Add a destination for the ${key} canvas first.`);
      destinationDialog(this, null, key);
      return;
    }
    if (!opts.titled) {
      if (opts.ask && this.settings.askTitle !== false) { if (!(await goLiveDialog(this, [key]))) return; }
      else applySavedTitle(this, [key]);
    }
    this.audio.resume();
    const firstLive = !CANVAS_KEYS.some((k) => this.isLive(k));
    try {
      this.liveSince[key] = Date.now();
      const n = await this.captures[key].startStreaming();
      if (firstLive) {
        const names = this.settings.destinations.filter((d) => d.enabled !== false && d.hasKey && (d.canvas === key || this.goingLiveAll)).map((d) => d.name);
        this.chat.announce([...new Set(names)]);
      }
      toast(`${LABEL[key]}: going live on ${n} destination${n === 1 ? '' : 's'}`, 'ok');
    } catch (e) { toast(`Couldn’t start ${key} stream: ${e.message}`, 'error', 8000); }
    this.renderMonitors(); this.renderControls();
  }

  async stopLive(key) {
    await this.captures[key].stopStreaming();
    this.renderMonitors(); this.renderControls();
  }

  isLive(key) { return this.captures[key].want.stream; }
  isRecording(key) { return this.captures[key].want.record; }

  async goLiveAll(opts = {}) {
    const keys = CANVAS_KEYS.filter((k) => this.canvasOn(k) && this.destsFor(k).some((d) => d.enabled !== false && d.hasKey));
    if (!keys.length) { toast('Add a destination to go live.'); settingsDialog(this, 'destinations'); return; }
    if (keys.some((k) => this.isLive(k))) { for (const k of CANVAS_KEYS) if (this.isLive(k)) await this.stopLive(k); return; }
    if (opts.ask && this.settings.askTitle !== false) { if (!(await goLiveDialog(this, keys))) return; }
    else applySavedTitle(this, keys);
    this.goingLiveAll = true;
    try { for (const k of keys) await this.goLive(k, { titled: true }); } finally { this.goingLiveAll = false; }
  }

  async toggleRecord(key) {
    if (!this.ffmpegOk) { toast('FFmpeg is unavailable, so recording is disabled.', 'error'); return; }
    this.audio.resume();
    try {
      if (this.isRecording(key)) await this.captures[key].stopRecording();
      else await this.captures[key].startRecording();
    } catch (e) { toast(`Recording error: ${e.message}`, 'error'); }
    await this.stemSync();
    this.renderMonitors(); this.renderControls();
  }

  // Separate audio files run from the first recording starting to the last one stopping.
  async stemSync() {
    const recording = CANVAS_KEYS.some((k) => this.isRecording(k));
    try {
      if (recording && !this.stems.running && this.settings.recording.stems !== false) await this.stems.start();
      else if (!recording && this.stems.running) { const f = await this.stems.stop(); if (f) this.afterStems(f); }
    } catch (e) { window.api.log(`stems: ${e.message}`); toast(`Couldn’t record the separate audio files: ${e.message}`, 'error', 8000); }
  }

  // Cue Edit is a separate program: offer to open the session there, or do it straight away.
  async afterStems(folder) {
    this.lastSession = folder;
    const m = this.settings.recording.openInEditor;
    if (m === 'auto') return this.openInEditor(folder);
    if (m === 'off') { toast('Saved each audio source separately for editing.', 'ok'); return; }
    toast('Saved each audio source separately for editing.', 'ok', 12000, { label: 'Open in Cue Edit', run: () => this.openInEditor(folder) });
  }

  async openInEditor(folder) {
    const r = await window.api.stems.openInEditor(folder || this.lastSession);
    if (r && r.reason === 'none') toast('Record something first, then it can be opened in Cue Edit.', 'info');
    else if (r && !r.ok) toast('Couldn’t open Cue Edit. Is it installed? Download it from github.com/ohnomediaowen/Cue-Edit/releases', 'error', 9000);
  }

  async recordAll() {
    const rec = CANVAS_KEYS.filter((k) => this.isRecording(k));
    if (rec.length) { for (const k of rec) await this.toggleRecord(k); return; }
    const keys = CANVAS_KEYS.filter((k) => this.canvasOn(k) && this.settings.recording.canvases[k]);
    if (!keys.length) { toast('Choose which canvases to record in Settings → Recording.'); return; }
    for (const k of keys) await this.toggleRecord(k);
  }

  async toggleDestination(d) {
    const enabled = d.enabled === false;
    this.settings = await window.api.upsertDestination({ id: d.id, enabled });
    if (this.isLive(d.canvas)) {
      if (enabled) await window.api.out.streamStart(d.canvas, [d.id]);
      else await window.api.out.streamStop(d.canvas, [d.id]);
    }
    this.renderMonitors();
  }

  // ---------- chrome / rendering ----------
  bindChrome() {
    $('#btnImport').addEventListener('click', () => obsImportDialog(this));
    document.querySelectorAll('.view-tab').forEach((b) => b.addEventListener('click', () => this.setTab(b.dataset.tab)));
    $('#btnPhones').addEventListener('click', () => phonesDialog(this));
    const bar = $('#showBar');
    bar.querySelector('.sb-go').addEventListener('click', () => this.showHost.action({ type: 'go' }));
    bar.querySelector('.sb-stop').addEventListener('click', () => this.showHost.action({ type: 'stopAll' }));
    bar.querySelector('.sb-next').addEventListener('click', () => this.setTab('show'));
    bar.querySelector('.sb-pad').addEventListener('click', () => window.cueline.padToggle());
    bar.querySelector('.sb-pl').addEventListener('click', () => window.cueline.playlistToggle());
    $('#btnSettings').addEventListener('click', () => settingsDialog(this));
    $('#btnChat').addEventListener('click', async () => {
      const open = !(this.settings.chat && this.settings.chat.panelOpen !== false);
      this.settings = await window.api.saveSettings({ chat: { ...(this.settings.chat || {}), panelOpen: open } });
      this.applyChatPanel();
    });
    this.$addBtn = $('#srcAdd');
    $('#srcAdd').addEventListener('click', (e) => { const r = e.currentTarget.getBoundingClientRect(); this.addSourceMenu(r.left, r.bottom + 4); });
    $('#srcRemove').addEventListener('click', () => { const it = this.selectedItem(); if (it) this.removeItem(it); });
    $('#srcUp').addEventListener('click', () => { const it = this.selectedItem(); if (it) this.moveItem(it, 1); });
    $('#srcDown').addEventListener('click', () => { const it = this.selectedItem(); if (it) this.moveItem(it, -1); });
    $('#btnAdvAudio').addEventListener('click', () => advancedAudioDialog(this));
    $('#btnPopout').prepend(icon('popout', 14), ' ');
    $('#btnPopout').addEventListener('click', () => this.popoutProgram());
    $('#srcCopy').addEventListener('click', () => { const it = this.selectedItem(); if (it) this.copyItems([it]); });
    $('#srcPaste').addEventListener('click', (e) => {
      const r = e.currentTarget.getBoundingClientRect();
      contextMenu(r.left, r.bottom + 4, [
        { label: 'Paste (same source)', action: () => this.pasteItems('reference') },
        { label: 'Paste as a copy', action: () => this.pasteItems('duplicate') },
      ]);
    });
    $('#srcProps').addEventListener('click', () => { const it = this.selectedItem(); if (it) this.openItemProperties(it); });
    $('#sceneAdd').addEventListener('click', () => this.addScene());
    $('#sceneRemove').addEventListener('click', () => this.removeScene(this.editScene()));
    $('#sceneUp').addEventListener('click', () => this.moveScene(this.editScene(), -1));
    $('#sceneDown').addEventListener('click', () => this.moveScene(this.editScene(), 1));
    this.bindSwitcher();
    $('#btnLiveAll').addEventListener('click', () => this.goLiveAll({ ask: true }));
    $('#btnDiag').addEventListener('click', () => this.videoDiagnostics());
    $('#btnRecAll').addEventListener('click', () => this.recordAll());
    $('#btnCueEdit').addEventListener('click', () => this.openInEditor());
    for (const k of CANVAS_KEYS) {
      const m = $(`.monitor[data-key="${k}"]`);
      m.querySelector('.go-live').addEventListener('click', () => (this.isLive(k) ? this.stopLive(k) : this.goLive(k, { ask: true })));
      m.querySelector('.rec').addEventListener('click', () => this.toggleRecord(k));
      m.addEventListener('pointerdown', () => this.setActiveCanvas(k));
    }
    document.addEventListener('keydown', (e) => this.onKey(e));
    // Which panel Copy / Paste / Duplicate act on: the last one you clicked in.
    const track = (sel, name) => { const el = $(sel); if (el) { el.addEventListener('pointerdown', () => { this.editFocus = name; }, true); el.addEventListener('focusin', () => { this.editFocus = name; }); } };
    track('.panel-scenes', 'scenes');
    track('.panel-sources', 'sources');
    for (const k of CANVAS_KEYS) track(`.monitor[data-key="${k}"]`, 'sources');
    // Hold mixer rebuilds while a fader or knob is in the hand.
    const mix = $('#mixerList');
    mix.addEventListener('pointerdown', (e) => { if (e.target.closest('input')) this._mixerHeld = true; });
    const letGo = () => { if (!this._mixerHeld) return; this._mixerHeld = false; if (this._mixerPending) { this._mixerPending = false; this.renderMixer(); } };
    window.addEventListener('pointerup', letGo);
    window.addEventListener('pointercancel', letGo);
    $('.monitor[data-key="horizontal"]').classList.add('active');
  }

  onKey(e) {
    if (document.querySelector('.modal-back')) return;
    if (this.tab !== 'studio') return;
    const tag = (e.target.tagName || '').toLowerCase();
    if (['input', 'textarea', 'select'].includes(tag)) return;
    // Scene hotkeys: to preview in studio mode, straight to program otherwise.
    const combo = keyCombo(e);
    const hot = combo && this.collection.scenes.find((sc) => sc.hotkey && sc.hotkey === combo);
    if (hot && !e.repeat) { e.preventDefault(); this.pickScene(hot.id); return; }
    const it = this.selectedItem();
    const step = e.shiftKey ? 10 : 1;
    const ed = this.editors[this.activeCanvas];
    if (e.key === 'Enter' && this.studioMode && tag !== 'button' && !e.repeat) {
      // Enter: Transition. Shift+Enter: Cut.
      e.preventDefault();
      this.transition(e.shiftKey ? 'cut' : null);
      return;
    }
    const mod = e.ctrlKey || e.metaKey;
    if (mod && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === 'c') { e.preventDefault(); this.studioEdit('copy'); return; }
      if (k === 'x') { e.preventDefault(); this.studioEdit('cut'); return; }
      if (k === 'v') { e.preventDefault(); this.studioEdit(e.shiftKey ? 'pasteCopy' : 'paste'); return; }
      if (k === 'd') { e.preventDefault(); this.studioEdit('duplicate'); return; }
      if (e.key === ']' && it) { e.preventDefault(); this.moveItem(it, e.shiftKey ? 'top' : 1); return; }
      if (e.key === '[' && it) { e.preventDefault(); this.moveItem(it, e.shiftKey ? 'bottom' : -1); return; }
    }
    switch (e.key) {
      case 'Delete': case 'Backspace': if (this.editFocus === 'scenes' || it) { e.preventDefault(); this.studioEdit('delete'); } break;
      case 'ArrowLeft': if (it) { e.preventDefault(); ed.nudge(-step, 0); } break;
      case 'ArrowRight': if (it) { e.preventDefault(); ed.nudge(step, 0); } break;
      case 'ArrowUp': if (it) { e.preventDefault(); ed.nudge(0, -step); } break;
      case 'ArrowDown': if (it) { e.preventDefault(); ed.nudge(0, step); } break;
      case 'Escape': this.select(null); break;
      case ' ':
        // Space runs the show from the studio too (the same GO as the Show tab).
        if (!e.metaKey && !e.ctrlKey && !e.altKey && !e.repeat && tag !== 'button') { e.preventDefault(); this.showHost.action({ type: 'go' }); }
        break;
      default:
        if (/^[1-9]$/.test(e.key) && !e.metaKey && !e.ctrlKey) {
          const sc = this.collection.scenes[parseInt(e.key, 10) - 1];
          if (sc) this.pickScene(sc.id);
        }
    }
  }

  timerDefaults() { return defaultTimerSettings(); }

  menu(cmd) {
    if (cmd === 'import-obs') obsImportDialog(this);
    if (cmd === 'settings') settingsDialog(this);
    if (cmd.startsWith('settings:')) settingsDialog(this, cmd.slice(9));
    if (cmd === 'show-settings') this.showHost.openSettings();
    if (cmd === 'studio-tab') this.setTab('studio');
    if (cmd === 'show-tab') this.setTab('show');
    if (cmd === 'live-all') this.goLiveAll({ ask: true });
    if (cmd === 'popout-program') this.popoutProgram();
    if (cmd === 'timer') openTimerPanel(this);
    if (cmd === 'record-all') this.recordAll();
    if (cmd === 'phones') phonesDialog(this);
    if (cmd === 'export') window.api.exportCollection().then((f) => f && toast(`Exported to ${f}`, 'ok'));
    if (cmd === 'new-collection') {
      confirmDialog('Start a new, empty scene collection?', { okLabel: 'Start fresh', detail: 'Your current scenes are backed up first.' }).then(async (ok) => {
        if (ok) await this.loadCollection(await window.api.newCollection(), false);
      });
    }
  }

  renderAll() {
    $('#collectionName').textContent = this.collection.name || '';
    for (const k of CANVAS_KEYS) {
      const c = this.settings.canvases[k];
      $(`.monitor[data-key="${k}"] .dims`).textContent = `${c.width}×${c.height} · ${c.fps} fps`;
    }
    this.renderScenes();
    this.renderSources();
    this.renderMixer();
    this.renderMonitors();
    this.renderControls();
    this.renderSwitcher();
    this.drawOverlays();
  }

  renderScenes() { keepView($('#sceneList'), () => this._renderScenes()); }

  _renderScenes() {
    const ul = clear($('#sceneList'));
    this.collection.scenes.forEach((sc, i) => {
      const li = h('li', {
        'data-key': sc.id,
        class: 'row-item' + (sc.id === this.editScene().id ? ' selected' : '') + (sc.id === this.collection.currentSceneId ? ' on-program' : ''),
        tabIndex: 0, role: 'option', 'aria-selected': String(sc.id === this.editScene().id),
        onClick: () => this.pickScene(sc.id),
        // Studio mode: double-click sends a scene straight to program (like OBS).
        onDblclick: () => { if (this.studioMode) { this.setPreviewScene(sc.id); this.transition(); } else this.renameScene(sc); },
        onKeydown: (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey) { e.stopPropagation(); this.pickScene(sc.id); } if (e.key === 'F2' && !this.collection.scenes.some((x) => x.hotkey && x.hotkey === keyCombo(e))) this.renameScene(sc); },
        onContextmenu: (e) => {
          e.preventDefault();
          contextMenu(e.clientX, e.clientY, [
            ...(this.studioMode ? [{ label: 'Send to program', action: () => { this.setPreviewScene(sc.id); this.transition(); } }, '-'] : []),
            { label: 'Rename…', action: () => this.renameScene(sc) },
            { label: sc.hotkey ? `Hotkey: ${sc.hotkey}…` : 'Set hotkey…', action: () => this.setSceneHotkey(sc) },
            { label: 'Duplicate', action: () => this.duplicateScene(sc) },
            { label: 'Copy scene', action: () => { this.editFocus = 'scenes'; this.pickScene(sc.id); this.studioEdit('copy'); } },
            { label: this.sceneClip && this.clipKind === 'scene' ? `Paste scene “${this.sceneClip.name}”` : 'Paste scene', disabled: !(this.sceneClip && this.clipKind === 'scene'), action: () => this.duplicateScene(this.sceneClip, sc) },
            { label: 'Paste copied source here', disabled: !this.clip, action: () => { const n = this.pasteItems('reference', sc); if (n) toast(`Pasted into ${sc.name}`, 'ok'); } },
            '-',
            { label: 'Delete', action: () => this.removeScene(sc) },
          ]);
        },
      },
      h('span', { class: 'key-hint', title: sc.hotkey ? `Hotkey ${sc.hotkey}` : '' }, sc.hotkey || (i < 9 ? String(i + 1) : '')),
      h('span', { class: 'name' }, sc.name),
      sc.id === this.collection.currentSceneId ? h('span', { class: 'tag tag-pgm', title: 'On program' }, 'PGM') : null,
      this.studioMode && sc.id === this.collection.previewSceneId ? h('span', { class: 'tag tag-pvw', title: 'In preview' }, 'PVW') : null,
      h('span', { class: 'count muted' }, String(sc.items.length)));
      ul.append(li);
    });
  }

  renderSources() { keepView($('#sourceList'), () => this._renderSources()); }

  _renderSources() {
    const ul = clear($('#sourceList'));
    const sc = this.editScene();
    if (!sc) return;
    if (!sc.items.length) {
      ul.append(h('li', { class: 'empty' }, h('p', null, 'This scene is empty.'), h('button', { class: 'btn btn-small', onClick: (e) => { const r = e.currentTarget.getBoundingClientRect(); this.addSourceMenu(r.left, r.bottom + 4); } }, icon('plus'), ' Add a source')));
    }
    // The list is in the active canvas's stacking order, top layer first. Click the H/V canvas to
    // switch which order you're editing; drag rows to restack.
    const key = this.activeCanvas;
    const own = key === 'vertical' && Array.isArray(sc.vOrder);
    const lg = $('.panel-sources .order-for');
    if (lg) {
      clear(lg).append(...[
        h('span', { class: 'muted' }, 'Layer order: '),
        ...CANVAS_KEYS.map((k) => h('button', { class: `ord-btn ord-${k}` + (k === key ? ' on' : ''), 'aria-pressed': String(k === key), title: `Show and edit the ${k} canvas’s layer order`, onClick: () => this.setActiveCanvas(k) }, k === 'horizontal' ? 'Horizontal' : 'Vertical')),
        key === 'vertical' ? h('label', { class: 'check small', title: 'Stack layers differently on the vertical canvas' },
          h('input', { type: 'checkbox', checked: own, onChange: (e) => this.setIndependentOrder(e.target.checked) }), h('span', null, 'own order')) : null].filter(Boolean));
    }
    const stack = layerOrder(sc, key);
    const dropAt = (li, e) => {
      const r = li.getBoundingClientRect();
      return e.clientY < r.top + r.height / 2 ? 'above' : 'below';
    };
    for (const it of [...stack].reverse()) {
      const src = this.collection.sources[it.sourceId];
      if (!src) continue;
      const rt = this.runtimes.get(src.id);
      const warn = src.needsSetup || src.type === 'unsupported' || (rt && rt.status && !rt.ready);
      const visual = SOURCE_TYPES[src.type] ? SOURCE_TYPES[src.type].video : true;
      const visBtn = (key) => {
        const tk = key === 'horizontal' ? 'h' : 'v';
        const t = it[tk];
        const vis = !t || t.visible !== false;
        return h('button', {
          class: `icon-btn vis vis-${key}` + (vis ? ' on' : ''),
          title: `${vis ? 'Hide' : 'Show'} on ${key} canvas`, 'aria-label': `${vis ? 'Hide' : 'Show'} ${src.name} on ${key} canvas`, 'aria-pressed': String(vis),
          onClick: (e) => {
            e.stopPropagation();
            if (!it[tk]) this.compositor.transform(it, key);
            if (it[tk]) it[tk].visible = !vis;
            this.commit();
          },
        }, h('span', { class: 'vis-letter' }, key === 'horizontal' ? 'H' : 'V'));
      };
      ul.append(h('li', {
        'data-key': it.id,
        class: 'row-item' + (it.id === this.selectedId ? ' selected' : ''), tabIndex: 0, role: 'option',
        title: rt && rt.status ? rt.status : '',
        onClick: () => this.select(it.id),
        onDblclick: () => this.openItemProperties(it),
        onKeydown: (e) => { if (e.key === 'Enter') this.openItemProperties(it); },
        onContextmenu: (e) => { e.preventDefault(); this.select(it.id); this.itemContextMenu(it, e.clientX, e.clientY); },
        draggable: true,
        onDragstart: (e) => { this._dragItem = it; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', it.id); e.currentTarget.classList.add('dragging'); },
        onDragend: (e) => { this._dragItem = null; e.currentTarget.classList.remove('dragging'); ul.querySelectorAll('.drop-above,.drop-below').forEach((x) => x.classList.remove('drop-above', 'drop-below')); },
        onDragover: (e) => {
          if (!this._dragItem || this._dragItem === it) return;
          e.preventDefault();
          const li = e.currentTarget, w = dropAt(li, e);
          li.classList.toggle('drop-above', w === 'above'); li.classList.toggle('drop-below', w === 'below');
        },
        onDragleave: (e) => e.currentTarget.classList.remove('drop-above', 'drop-below'),
        onDrop: (e) => {
          const moving = this._dragItem;
          if (!moving || moving === it) return;
          e.preventDefault();
          // The list is top-first, so "above" in the list means higher in the stack.
          const rest = stack.filter((x) => x !== moving);
          const idx = rest.indexOf(it) + (dropAt(e.currentTarget, e) === 'above' ? 1 : 0);
          placeLayer(sc, moving, idx, key);
          this.commit();
        },
      },
      h('span', { class: 'src-icon' }, icon(SOURCE_TYPES[src.type] ? SOURCE_TYPES[src.type].icon : 'question', 14)),
      h('span', { class: 'name' }, src.name),
      warn ? h('span', { class: 'warn', title: (rt && rt.status) || 'Needs setup — open properties' }, icon('warn', 14)) : null,
      visual ? visBtn('horizontal') : null,
      visual ? visBtn('vertical') : null,
      h('button', { class: 'icon-btn' + (it.locked ? ' on' : ''), 'aria-label': it.locked ? 'Unlock' : 'Lock', title: it.locked ? 'Unlock' : 'Lock', onClick: (e) => { e.stopPropagation(); it.locked = !it.locked; this.commit(); } }, icon(it.locked ? 'lock' : 'unlock', 14))));
    }
    const sel = this.selectedItem();
    for (const id of ['srcRemove', 'srcUp', 'srcDown', 'srcProps', 'srcCopy']) $('#' + id).disabled = !sel;
    const paste = $('#srcPaste');
    if (paste) paste.disabled = !this.clip;
  }

  isAudioSource(s) {
    return !!(SOURCE_TYPES[s.type] && SOURCE_TYPES[s.type].audio || (s.type === 'screen' && s.settings && s.settings.captureAudio));
  }

  mixerChannels() {
    const sc = this.currentScene();
    const inScene = new Set(sc ? sc.items.filter((i) => (i.h ? i.h.visible !== false : true) || (i.v ? i.v.visible !== false : true)).map((i) => i.sourceId) : []);
    // nested scenes contribute their audio too
    if (sc) for (const it of sc.items) {
      const s = this.collection.sources[it.sourceId];
      if (s && s.type === 'scene') { const ns = this.collection.scenes.find((x) => x.id === s.id); if (ns) ns.items.forEach((i) => inScene.add(i.sourceId)); }
    }
    return Object.values(this.collection.sources)
      .filter((s) => this.isAudioSource(s))
      .filter((s) => s.global || inScene.has(s.id))
      .map((s) => ({ src: s, live: true }));
  }

  // Not while a fader is being dragged: rebuilding would drop it mid-move.
  renderMixer() {
    if (this._mixerHeld) { this._mixerPending = true; return; }
    keepView($('#mixerList'), () => this._renderMixer());
  }

  _renderMixer() {
    const host = clear($('#mixerList'));
    const chans = this.mixerChannels();
    const liveIds = new Set(chans.map((c) => c.src.id));
    // apply levels for every audio source
    for (const src of Object.values(this.collection.sources)) {
      if (this.isAudioSource(src)) applyAudio(this, src, liveIds.has(src.id));
    }
    // The same sound going out twice (Desktop audio hearing Cue Stream's own playback, etc.)
    for (const w of doubledAudio(this, chans)) {
      host.append(h('div', { class: 'mix-warn', role: 'status' }, icon('warn', 14), h('span', null, w.text),
        h('div', { class: 'mix-warn-fixes' }, w.fixes.map((f) => h('button', { class: 'btn btn-small', onClick: f.run }, f.label)))));
    }
    if (!chans.length) host.append(h('p', { class: 'muted empty-note' }, 'No audio in this scene yet. Add an audio input below.'));
    const devs = this.audioInputs || [];
    if (!this.audioInputs) this.refreshAudioInputs();
    for (const { src } of chans) {
      const vol = src.volume ?? 1;
      const db = vol > 0 ? (20 * Math.log10(vol)).toFixed(1) : '-∞';
      const dbLabel = h('span', { class: 'db' }, `${db} dB`);
      const meter = h('canvas', { class: 'meter', width: 300, height: 8, dataset: { id: src.id } });
      const rt = this.runtimes.get(src.id);
      host.append(h('div', { 'data-key': src.id, class: 'channel' + (src.muted ? ' muted-ch' : ''), onContextmenu: (e) => {
        e.preventDefault();
        const inAny = this.collection.scenes.some((sc) => sc.items.some((i) => i.sourceId === src.id));
        contextMenu(e.clientX, e.clientY, [
          { label: 'Filters…', action: () => filtersDialog(this, src) },
          { label: 'Advanced Audio Properties…', action: () => advancedAudioDialog(this) },
          '-',
          { label: 'Monitor Off', checked: monitoringOf(src) === 'off', action: () => { setMonitoring(src, 'off'); this.commit(); } },
          { label: 'Monitor Only (mute output)', checked: monitoringOf(src) === 'monitor', action: () => { setMonitoring(src, 'monitor'); this.commit(); } },
          { label: 'Monitor and Output', checked: monitoringOf(src) === 'both', action: () => { setMonitoring(src, 'both'); this.commit(); } },
          '-',
          { label: 'Properties…', action: () => this.openItemProperties({ sourceId: src.id }) },
          { label: src.global ? 'Only in scenes it’s added to' : 'Always on (every scene)', action: () => { src.global = !src.global; this.commit(); } },
          { label: 'Remove from the mixer', disabled: inAny && !src.global, action: () => { if (inAny) src.global = false; else { delete this.collection.sources[src.id]; this.runtimes.remove(src.id); } this.commit(); } },
        ]);
      } },
        h('div', { class: 'ch-head' },
          h('span', { class: 'name', title: rt && rt.status ? rt.status : src.name }, src.name),
          src.global ? h('span', { class: 'pill' }, 'always on') : null,
          (src.filters || []).some((f) => f.enabled !== false) ? h('button', { class: 'pill pill-fx', title: 'Filters on this source', onClick: () => filtersDialog(this, src) }, 'FX') : null,
          monitoringOf(src) === 'monitor' ? h('span', { class: 'pill pill-warn', title: 'Monitor Only: you hear it, the stream doesn’t' }, 'monitor only') : null,
          (src.audio && (src.audio.mono || src.audio.balance || src.audio.syncMs)) ? h('span', { class: 'pill', title: [src.audio.mono ? 'Mono' : '', src.audio.balance ? `Balance ${Math.round(src.audio.balance * 100)}` : '', src.audio.syncMs ? `Sync +${src.audio.syncMs} ms` : ''].filter(Boolean).join(' · ') }, [src.audio.mono ? 'M' : '', src.audio.syncMs ? `+${src.audio.syncMs}ms` : ''].filter(Boolean).join(' ') || 'bal') : null,
          rt && rt.status && !rt.ready ? h('span', { class: 'warn', title: rt.status }, icon('warn', 13)) : null,
          dbLabel),
        src.type === 'audio_in' ? this.inputPicker(src, devs) : null,
        meter,
        h('div', { class: 'ch-controls' },
          h('input', { type: 'range', min: 0, max: 1.5, step: 0.01, value: vol, 'aria-label': `${src.name} volume`, onInput: (e) => {
            src.volume = parseFloat(e.target.value);
            dbLabel.textContent = `${src.volume > 0 ? (20 * Math.log10(src.volume)).toFixed(1) : '-∞'} dB`;
            this.audio.setLevel(src.id, { volume: src.volume, muted: !!src.muted, live: true, monitoring: monitoringOf(src) });
            this.markDirty();
          } }),
          h('button', { class: 'icon-btn' + (src.muted ? ' danger' : ''), 'aria-label': src.muted ? `Unmute ${src.name}` : `Mute ${src.name}`, 'aria-pressed': String(!!src.muted), title: src.muted ? 'Unmute' : 'Mute', onClick: () => { src.muted = !src.muted; this.commit(); } }, icon(src.muted ? 'mute' : 'speaker', 14)),
          h('button', { class: 'icon-btn' + (monitoringOf(src) !== 'off' ? ' on' : ''), 'aria-label': `Monitor ${src.name}`, 'aria-pressed': String(monitoringOf(src) !== 'off'), title: 'Hear this source (monitoring). Right-click the channel for Monitor Only.', onClick: () => { setMonitoring(src, monitoringOf(src) === 'off' ? 'both' : 'off'); this.commit(); } }, icon('headphones', 14)),
          h('button', { class: 'icon-btn', 'aria-label': `${src.name} audio options`, title: 'Filters, advanced audio, monitoring', onClick: (e) => { const r = e.currentTarget.getBoundingClientRect(); e.currentTarget.closest('.channel').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: r.left, clientY: r.bottom + 2 })); } }, icon('gear', 14)))));
    }
    host.append(h('div', { class: 'mixer-add' },
      h('button', { class: 'btn btn-small', onClick: (e) => { const r = e.currentTarget.getBoundingClientRect(); this.addAudioInputMenu(r.left, r.top); } }, icon('plus', 14), ' Add audio input'),
      h('button', { class: 'btn btn-small', title: 'Capture what this computer plays', onClick: () => this.addAudioSource('audio_out') }, icon('desktopAudio', 14), ' Desktop audio')));
  }

  // Microphones, interfaces, mixers, capture-card audio, loopback devices (BlackHole, VB-Cable).
  async refreshAudioInputs() {
    if (this._ain) return this._ain;
    this._ain = (async () => {
      try {
        await window.api.askMedia('microphone');
        let ds = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
        if (ds.length && !ds[0].label) {
          try { const st = await navigator.mediaDevices.getUserMedia({ audio: true }); st.getTracks().forEach((t) => t.stop()); } catch (e) { /* no permission */ }
          ds = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
        }
        this.audioInputs = ds.filter((d) => d.deviceId !== 'communications').map((d, i) => ({ id: d.deviceId, label: d.label || `Input ${i + 1}` }));
      } catch (e) { this.audioInputs = []; }
      if (!this._ainWatch) { this._ainWatch = true; navigator.mediaDevices.addEventListener('devicechange', () => { this._ain = null; this.refreshAudioInputs(); }); }
      this._ain = null;
      this.scheduleRender();
      return this.audioInputs;
    })();
    return this._ain;
  }

  inputPicker(src, devs) {
    const cur = (src.settings || {}).deviceId;
    const list = devs.length ? devs : [{ id: cur || '', label: (src.settings || {}).label || 'Default input' }];
    return h('select', { class: 'ch-device', 'aria-label': `${src.name} input device`, title: 'Which input this channel listens to',
      onChange: (e) => {
        const d = list.find((x) => x.id === e.target.value);
        src.settings = { ...(src.settings || {}), deviceId: d.id, label: d.label };
        delete src.needsSetup;
        this.runtimes.reload(src);
        this.commit();
      } }, list.map((d) => h('option', { value: d.id, selected: d.id === cur }, d.label)));
  }

  async addAudioInputMenu(x, y) {
    const devs = await this.refreshAudioInputs();
    if (!devs.length) { toast('No audio inputs found. Plug one in, or allow microphone access in your system settings.', 'error', 7000); return; }
    const used = new Set(Object.values(this.collection.sources).filter((s) => s.type === 'audio_in').map((s) => (s.settings || {}).deviceId));
    contextMenu(x, Math.max(8, y - 30 * Math.min(devs.length, 12) - 10), devs.map((d) => ({
      label: (used.has(d.id) ? '✓ ' : '') + d.label,
      action: () => this.addAudioSource('audio_in', d),
    })));
  }

  // New audio sources from the mixer are always on (every scene), like OBS's Mic/Aux.
  addAudioSource(type, dev) {
    const label = dev ? dev.label.replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)$/i, '').replace(/^Default - /, '') : 'Desktop audio';
    const src = { id: L.uid('src'), name: this.uniqueName(label), type, settings: dev ? { deviceId: dev.id, label: dev.label } : {}, volume: 1, muted: false, global: true };
    this.collection.sources[src.id] = src;
    this.runtimes.ensure(src);
    this.commit();
    toast(`${src.name} added to the mixer (on in every scene — untick “Always on” in its properties to limit it)`, 'ok', 5000);
  }

  meterLoop() {
    const draw = () => {
      for (const c of document.querySelectorAll('canvas.meter')) {
        const v = this.audio.meter(c.dataset.id);
        const g = c.getContext('2d');
        const w = c.width, hh = c.height;
        g.clearRect(0, 0, w, hh);
        g.fillStyle = 'rgba(255,255,255,0.06)';
        g.fillRect(0, 0, w, hh);
        const grad = g.createLinearGradient(0, 0, w, 0);
        grad.addColorStop(0, '#3ecf8e'); grad.addColorStop(0.7, '#3ecf8e'); grad.addColorStop(0.85, '#ffb020'); grad.addColorStop(1, '#ff4d5e');
        g.fillStyle = grad;
        g.fillRect(0, 0, w * v, hh);
      }
      requestAnimationFrame(draw);
    };
    requestAnimationFrame(draw);
  }

  renderMonitors() {
    for (const k of CANVAS_KEYS) {
      const m = $(`.monitor[data-key="${k}"]`);
      const st = this.status[k] || {};
      const live = this.isLive(k);
      const rec = this.isRecording(k);
      const anyUp = (st.destinations || []).some((d) => d.state === 'live');
      m.classList.toggle('is-live', live);
      m.classList.toggle('is-onair', anyUp);
      m.classList.toggle('is-rec', rec);
      const btn = m.querySelector('.go-live');
      btn.textContent = live ? 'End stream' : 'Go live';
      btn.classList.toggle('btn-live', live);
      const rb = m.querySelector('.rec');
      clear(rb).append(icon('record', 12), rec ? ' Stop' : ' Record');
      rb.classList.toggle('btn-rec', rec);
      const stats = m.querySelector('.stats');
      if (st.encoding && st.stats) {
        const s = st.stats;
        stats.textContent = `${s.fps ? Math.round(s.fps) : '–'} fps · ${s.bitrate ? Math.round(s.bitrate) : '–'} kbps${s.drop ? ` · ${s.drop} dropped` : ''}${st.backlog > 4e6 ? ' · encoder overloaded' : ''}`;
      } else stats.textContent = '';
      // destination chips
      const foot = clear(m.querySelector('.monitor-foot'));
      const stMap = new Map((st.destinations || []).map((d) => [d.id, d]));
      for (const d of this.destsFor(k)) {
        const ds = stMap.get(d.id);
        const state = live && d.enabled !== false ? (ds ? ds.state : 'starting') : (d.enabled === false ? 'off' : 'ready');
        const label = { live: 'Live', connecting: 'Connecting', starting: 'Starting', reconnecting: 'Reconnecting', waiting: 'Waiting', off: 'Off', ready: 'Ready' }[state] || state;
        foot.append(h('div', { class: `chip state-${state}`, title: ds && ds.message ? ds.message : '' },
          h('button', { class: 'chip-toggle', 'aria-label': `${d.enabled === false ? 'Enable' : 'Disable'} ${d.name}`, 'aria-pressed': String(d.enabled !== false), onClick: () => this.toggleDestination(d) }, h('span', { class: 'dot' })),
          h('button', { class: 'chip-name', onClick: () => destinationDialog(this, d) }, d.name),
          h('span', { class: 'chip-state' }, label + (ds && ds.state === 'live' && ds.bitrate ? ` ${Math.round(ds.bitrate)}k` : ''))));
      }
      foot.append(h('button', { class: 'chip chip-add', onClick: () => destinationDialog(this, null, k) }, icon('plus', 12), this.destsFor(k).length ? ' Add' : ` Add a ${k} destination`));
      // Say plainly why a destination isn't on air, and what to do about it.
      for (const d of this.destsFor(k)) {
        const ds = stMap.get(d.id);
        if (!live || d.enabled === false || !ds || ds.state === 'live') continue;
        const stuck = ds.state === 'reconnecting' || (ds.message && (ds.attempts || 0) >= 1);
        if (!stuck) continue;
        const why = explainDestError(d, ds.message || '');
        foot.append(h('div', { class: 'dest-problem', role: 'status' },
          h('b', null, `${d.name} isn’t live: `), why.text,
          ds.message ? h('details', null, h('summary', null, 'Details'), h('code', null, ds.message)) : null,
          why.fix ? h('button', { class: 'btn btn-small', onClick: () => destinationDialog(this, d) }, why.fix) : null));
      }
      if (st.error && !st.encoding) foot.append(h('span', { class: 'error small', title: st.error }, 'Last error: ' + st.error.slice(0, 80)));
    }
  }

  renderControls() {
    const anyLive = CANVAS_KEYS.some((k) => this.isLive(k));
    const anyRec = CANVAS_KEYS.some((k) => this.isRecording(k));
    const live = $('#btnLiveAll');
    live.classList.toggle('on', anyLive);
    clear(live).append(icon('live', 18), h('span', null, anyLive ? 'End all streams' : 'Go live everywhere'));
    const rec = $('#btnRecAll');
    rec.classList.toggle('on', anyRec);
    clear(rec).append(icon('record', 14), h('span', null, anyRec ? 'Stop recording' : 'Record'));
    const nH = this.destsFor('horizontal').filter((d) => d.enabled !== false).length;
    const nV = this.destsFor('vertical').filter((d) => d.enabled !== false).length;
    $('#liveSummary').textContent = `${nH} horizontal · ${nV} vertical destination${nH + nV === 1 ? '' : 's'}`;
    clearInterval(this._clock);
    const tick = () => {
      const since = CANVAS_KEYS.map((k) => this.status[k] && this.status[k].encoding ? this.status[k].since : null).filter(Boolean);
      $('#liveClock').textContent = since.length ? fmtDuration(Date.now() - Math.min(...since)) : '0:00:00';
    };
    tick();
    if (anyLive || anyRec) this._clock = setInterval(tick, 1000);
  }

  async renderStatusbar() {
    const m = await window.api.metrics().catch(() => null);
    const enc = this.encoders.find((e) => e.id === this.settings.encoder) || this.encoders[0];
    const parts = [];
    if (m) parts.push(`CPU ${m.cpu.toFixed(0)}%`, `Memory ${Math.round(m.memMB)} MB`);
    parts.push(`Encoder: ${enc ? enc.label.split(' (')[0].split(' —')[0] : 'none'}`);
    for (const k of CANVAS_KEYS) {
      const st = this.status[k];
      if (st && st.encoding && st.stats && st.stats.speed) parts.push(`${LABEL[k]} ${st.stats.speed.toFixed(2)}×`);
    }
    $('#statusText').textContent = parts.join('   ');
    this.renderVideoHealth();
  }

  // ---------- video diagnostics ----------
  // Every video the studio draws, with how fast it is really playing (media time against the
  // clock: 1.00× is normal) and how many frames the decoder dropped.
  videoReport() {
    const els = [...document.querySelectorAll('#videoHost video')];
    const rows = els.map((el) => {
      const q = el.getVideoPlaybackQuality ? el.getVideoPlaybackQuality() : null;
      const m = this._vspeed && this._vspeed.get(el);
      const name = el.srcObject ? 'Live input (camera / screen / phone)' : (decodeURIComponent(el.currentSrc || el.src || '').split(/[\\/=]/).pop() || 'video');
      return { name, live: !!el.srcObject, playing: !el.paused, w: el.videoWidth, h: el.videoHeight, speed: m && !el.paused ? m.speed : null, dropped: q ? q.droppedVideoFrames : null, total: q ? q.totalVideoFrames : null };
    });
    return { rows, render: this.compositor.stats.summary(), target: this.compositor.fps() };
  }

  // Once a second: how much media time each playing video advanced against the clock.
  sampleVideoSpeed() {
    if (!this._vspeed) this._vspeed = new WeakMap();
    const now = performance.now();
    for (const el of document.querySelectorAll('#videoHost video')) {
      if (el.srcObject) continue;
      const m = this._vspeed.get(el) || {};
      if (m.t != null && !el.paused && m.wasPlaying) {
        const d = el.currentTime - m.ct;
        if (d >= 0 && now - m.t > 500) m.speed = d / ((now - m.t) / 1000); // a loop restart makes d negative: keep the last value
      }
      m.t = now; m.ct = el.currentTime; m.wasPlaying = !el.paused;
      this._vspeed.set(el, m);
    }
  }

  renderVideoHealth() {
    const r = this.videoReport();
    this._lastReport = r;
    const b = $('#btnDiag');
    const slow = r.rows.filter((x) => x.speed != null && x.speed < 0.9);
    const lowFps = r.render && r.render.fps < r.target * 0.85;
    b.classList.toggle('warn', !!(slow.length || lowFps));
    const fps = r.render ? `${Math.round(r.render.fps)}/${r.target} fps` : '';
    b.textContent = slow.length ? `⚠ Video playing slow (${slow[0].speed.toFixed(2)}×) · ${fps}` : lowFps ? `⚠ Video ${fps}` : `Video ${fps}`;
  }

  async videoDiagnostics() {
    const gpu = await (window.api.gpu ? window.api.gpu() : Promise.resolve(null)).catch(() => null);
    const body = h('div');
    const draw = () => {
      const r = this.videoReport();
      const f = r.render || {};
      const fx = (v, d = 1) => (v == null || Number.isNaN(v) ? '–' : v.toFixed(d));
      const feat = gpu && gpu.features ? gpu.features : {};
      const hw = (k) => (feat[k] ? String(feat[k]) : 'unknown');
      const softCanvas = feat['2d_canvas'] && !/enabled/.test(feat['2d_canvas']);
      const softDecode = feat.video_decode && !/enabled/.test(feat.video_decode);
      clear(body).append(
        h('table', { class: 'diag-table' },
          h('tr', null, h('th', null, 'Program frame rate'), h('td', { class: f.fps < r.target * 0.85 ? 'bad' : '' }, `${fx(f.fps)} of ${r.target} fps`)),
          h('tr', null, h('th', null, 'Time between frames'), h('td', { class: f.gapP95 > 2.2 * (1000 / r.target) ? 'bad' : '' }, `${fx(f.gapMedian)} ms typical, ${fx(f.gapP95)} ms worst 5%`)),
          h('tr', null, h('th', null, 'Drawing a frame'), h('td', { class: f.drawP95 > 1000 / r.target ? 'bad' : '' }, `${fx(f.drawMedian)} ms typical, ${fx(f.drawP95)} ms worst 5%`)),
          h('tr', null, h('th', null, 'Canvas drawing on graphics card'), h('td', { class: softCanvas ? 'bad' : '' }, hw('2d_canvas'))),
          h('tr', null, h('th', null, 'Video decoding on graphics card'), h('td', { class: softDecode ? 'bad' : '' }, hw('video_decode'))),
          h('tr', null, h('th', null, 'Graphics card'), h('td', null, gpu && gpu.device ? `${gpu.device.description || `${gpu.device.vendorId}:${gpu.device.deviceId}`} ${gpu.device.driver ? `(driver ${gpu.device.driver})` : ''}` : 'unknown'))),
        h('h3', { style: 'margin:14px 0 6px;font-size:13px' }, 'Videos'),
        r.rows.length ? h('table', { class: 'diag-table' },
          h('tr', null, h('th', null, 'Video'), h('th', null, 'Size'), h('th', null, 'Speed'), h('th', null, 'Dropped frames')),
          r.rows.map((x) => h('tr', null,
            h('td', null, x.name),
            h('td', null, x.w ? `${x.w}×${x.h}` : '–'),
            h('td', { class: x.speed != null && x.speed < 0.9 ? 'bad' : '' }, x.live ? 'live' : !x.playing ? 'paused' : x.speed == null ? 'measuring…' : `${x.speed.toFixed(2)}×`),
            h('td', { class: x.total && x.dropped / x.total > 0.05 ? 'bad' : '' }, x.total ? `${x.dropped} of ${x.total}` : '–')))) : h('p', { class: 'muted' }, 'No videos are playing in the studio right now. Start one, then look here.'),
        h('p', { class: 'muted', style: 'margin-top:10px' }, 'Speed should read 1.00×. If a video plays slower, or frames are dropped, use Copy details and send them over.'),
      );
      return { r, gpu };
    };
    draw();
    const timer = setInterval(draw, 1000);
    modal({
      title: 'Video diagnostics', wide: true, body,
      actions: [
        { label: 'Copy details', onClick: () => { const d = draw(); navigator.clipboard.writeText(JSON.stringify({ version: this.version, platform: this.platform, ...d }, null, 2)).then(() => toast('Copied', 'ok')); } },
        { label: 'Close', primary: true, onClick: (c) => c() },
      ],
      onClose: () => clearInterval(timer),
    });
  }
}

const app = new App();
window.__app = app;
app.init().catch((e) => {
  console.error(e);
  document.body.append(h('div', { class: 'fatal' }, `Cue Stream failed to start: ${e.message}`));
});
