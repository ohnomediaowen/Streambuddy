// Hosts the show (cue list, sound pad, playlists) in the Show tab and connects it to the studio:
// its audio becomes mixer sources, its video cues play into "Show video" sources, and broadcast
// cues switch scenes, go live and record. The show runs in a same-origin frame so it keeps its
// own page and styles while sharing this window's process (and so its audio streams).
import { h, $, toast, hostVideo, unhostVideo } from './dom.js';
import { ShowVideoStage } from './show-video.js';

// Menu commands that act on text fields when the studio has focus.
const NATIVE_EDIT = new Set(['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll', 'delete']);
// Show menu commands that work without leaving the studio.
const STAY = new Set(['save', 'saveAs', 'go', 'stopAll', 'pauseAll', 'resumeAll', 'clearStandby', 'videoOpen', 'videoClose', 'videoClear', 'videoIdentify', 'playheadUp', 'playheadDown', 'playheadTop', 'toggleShowMode']);

export class ShowHost {
  constructor(app) {
    this.app = app;
    this.ready = false;
    this.menuFn = null;
    this.readyWaiters = [];
    this.stage = new ShowVideoStage(app.audio.ctx);
    this.lastState = null;
    const base = window.cueline;
    // The show reaches the main process through this object (see src/show/frame-bridge.js).
    const overrides = {
      videoCmd: (cmd) => { base.videoCmd(cmd); this.stage.handle(cmd); },
      onMenu: (fn) => { this.menuFn = fn; },
    };
    window.cueStreamShowApi = new Proxy({}, { get: (_t, k) => (k in overrides ? overrides[k] : base[k]) });
    base.onMenu((cmd, arg) => this.onMenu(cmd, arg));
    window.cueStreamStudio = {
      showReady: () => this.onReady(),
      broadcast: (cue) => app.runBroadcast(cue),
      scenes: () => app.collection.scenes.map((s) => s.name),
      sources: () => [...new Set(Object.values(app.collection.sources)
        .filter((s) => s.type !== 'scene' && s.type !== 'unsupported')
        .map((s) => s.name))].sort((a, b) => a.localeCompare(b)),
      hasShowVideo: () => Object.values(app.collection.sources).some((s) => s.type === 'show_video'),
      // The iPad remote's Scenes page.
      remoteState: () => app.remoteStudioState(),
      remoteAction: (a) => app.remoteStudioAction(a),
      remoteClients: (n) => app.setRemoteClients(n),
    };
  }

  mount(host) {
    this.frame = h('iframe', { id: 'showFrame', title: 'Show', src: '../show/index.html', allow: 'autoplay; speaker-selection; midi' });
    host.append(this.frame);
  }

  get show() {
    try { return this.frame && this.frame.contentWindow && this.frame.contentWindow.cueStreamShow; } catch (e) { return null; }
  }

  onReady() {
    this.ready = true;
    window.api.showReady();
    for (const fn of this.readyWaiters.splice(0)) fn();
    this.app.onShowReady();
  }

  whenReady() { return this.ready ? Promise.resolve() : new Promise((r) => this.readyWaiters.push(r)); }

  streams() { const s = this.show; return s ? s.streams() : null; }

  // Video pad clips that are on the program feed right now: [{ el, alpha }].
  // Video pad clips that are on the program feed right now: [{ el, alpha }]. Their video elements
  // are moved into the studio page while on program, so they render at full frame rate (see
  // hostVideo in dom.js).
  programTakes() {
    const s = this.show;
    let takes = null;
    try { takes = s && s.programTakes ? s.programTakes() : null; } catch (e) { takes = null; }
    const now = new Set((takes || []).map((t) => t.el).filter(Boolean));
    if (!this.hostedTakes) this.hostedTakes = new Set();
    for (const el of now) if (!this.hostedTakes.has(el)) { hostVideo(el); this.hostedTakes.add(el); }
    for (const el of this.hostedTakes) if (!now.has(el)) { unhostVideo(el); this.hostedTakes.delete(el); }
    return takes;
  }

  onMenu(cmd, arg) {
    const showTab = this.app.tab === 'show';
    // In the Studio, Copy/Paste/Duplicate/Delete work on scenes and sources (typing in a box keeps
    // normal text editing).
    if (!showTab && ['copy', 'cut', 'paste', 'pasteCopy', 'duplicate', 'delete'].includes(cmd)) {
      const ae = document.activeElement;
      const typing = ae && ((/^(input|textarea)$/i.test(ae.tagName) && !/^(range|checkbox|radio|button)$/i.test(ae.type || '')) || ae.isContentEditable);
      if (!typing && !document.querySelector('.modal-back')) { this.app.studioEdit(cmd); return; }
      if (['copy', 'cut', 'paste'].includes(cmd)) window.cueline.nativeEdit(cmd);
      return;
    }
    if (!showTab && NATIVE_EDIT.has(cmd)) {
      if (cmd !== 'delete') window.cueline.nativeEdit(cmd);
      return;
    }
    if (cmd === 'pasteCopy' && showTab) cmd = 'paste';
    if (!this.menuFn) return;
    if (!showTab && !STAY.has(cmd)) this.app.setTab('show');
    this.menuFn(cmd, arg);
  }

  action(a) {
    const s = this.show;
    if (!s) { toast('The show is still loading.'); return; }
    s.unlock();
    s.action(a);
  }

  openSettings(tab) { const s = this.show; if (s) { this.app.setTab('show'); s.settings(tab); } }

  focus() { const s = this.show; if (s) { this.frame.focus(); s.focus(); } }

  state() { const s = this.show; try { return s ? s.state() : null; } catch (e) { return null; } }

  // The compact cue bar in the studio: what's next, what's running, GO and STOP.
  renderBar() {
    const bar = $('#showBar');
    if (!bar) return;
    const st = this.state();
    const key = JSON.stringify(st && { c: st.cue, r: st.running.map((r) => [r.id, r.paused, Math.ceil(r.remaining || 0)]), s: st.standby, p: st.playlist && [st.playlist.playing, st.playlist.trackId] });
    if (key === this.lastState) return;
    this.lastState = key;
    const next = bar.querySelector('.sb-next');
    const run = bar.querySelector('.sb-running');
    const go = bar.querySelector('.sb-go');
    if (!st) { next.textContent = 'Loading show…'; run.textContent = ''; go.disabled = true; return; }
    go.disabled = !st.cue;
    go.textContent = st.cue && st.standbyMode && !st.standby ? 'STANDBY' : 'GO';
    next.replaceChildren(...[
      h('span', { class: 'sb-label' }, st.cue ? (st.standby ? 'Standby' : 'Next') : 'End'),
      st.cue && st.cue.number ? h('span', { class: 'sb-num' }, `Q${st.cue.number}`) : null,
      h('span', { class: 'sb-name' }, st.cue ? st.cue.name : 'End of cue list'),
    ].filter(Boolean));
    next.dataset.color = st.cue && st.cue.color ? st.cue.color : '';
    next.title = st.cue && st.cue.notes ? st.cue.notes : '';
    const fmt = (s) => { s = Math.max(0, Math.ceil(s || 0)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
    const items = st.running.slice(0, 3).map((r) => h('span', { class: 'sb-run' + (r.paused ? ' paused' : '') }, `${r.number ? `Q${r.number} ` : ''}${r.name}${r.remaining != null ? ` · ${fmt(r.remaining)}` : ''}`));
    if (st.running.length > 3) items.push(h('span', { class: 'sb-run more' }, `+${st.running.length - 3}`));
    run.replaceChildren(...items);
  }
}
