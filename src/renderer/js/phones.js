// Studio side of phone cameras: answers each phone's WebRTC offer and keeps its live stream.
// Phone camera sources (runtime.js) pick a phone by id and draw its video.

export class PhoneManager {
  constructor() {
    this.peers = new Map(); // phone id -> { pc, stream, name, model, state }
    this.info = { running: false, urls: [], phones: [] };
    this.listeners = new Set();
    window.api.on.phoneOffer((o) => this.onOffer(o));
    window.api.on.phoneState((i) => { this.info = i; this.emit(); });
    window.api.on.phoneGone(({ id }) => {
      const p = this.peers.get(id);
      // The page closed (or the phone slept). WebRTC may still be up for a moment; let it time out.
      if (p && p.pc.connectionState !== 'connected') this.drop(id);
      this.emit();
    });
    window.api.phones.info().then((i) => { this.info = i; this.emit(); }).catch(() => {});
  }

  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit() { for (const fn of [...this.listeners]) { try { fn(); } catch (e) { console.error(e); } } }

  // Every phone the server has seen, plus whether its video is here right now.
  list() {
    const known = new Map((this.info.phones || []).map((p) => [p.id, { ...p }]));
    for (const [id, p] of this.peers) {
      const k = known.get(id) || { id, name: p.name, model: p.model };
      k.streaming = !!(p.stream && p.stream.getVideoTracks().length && p.state === 'connected');
      known.set(id, k);
    }
    return [...known.values()].sort((a, b) => String(a.name).localeCompare(String(b.name)));
  }

  streamFor(id) {
    const p = this.peers.get(id);
    return p && p.state === 'connected' && p.stream && p.stream.getVideoTracks().length ? p.stream : null;
  }

  nameFor(id) {
    const p = this.peers.get(id) || (this.info.phones || []).find((x) => x.id === id);
    return p ? p.name : '';
  }

  drop(id) {
    const p = this.peers.get(id);
    if (!p) return;
    try { p.pc.close(); } catch (e) { /* closed */ }
    this.peers.delete(id);
  }

  async onOffer({ id, name, model, sdp }) {
    this.drop(id);
    const pc = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle' });
    const entry = { pc, stream: new MediaStream(), name: name || 'Phone', model: model || '', state: 'connecting' };
    this.peers.set(id, entry);
    pc.ontrack = (e) => {
      const s = e.streams && e.streams[0];
      if (s) entry.stream = s;
      else if (!entry.stream.getTracks().includes(e.track)) entry.stream.addTrack(e.track);
      // Low latency over playback smoothness: phones are live cameras.
      try { if ('jitterBufferTarget' in e.receiver) e.receiver.jitterBufferTarget = 60; } catch (x) { /* older Chromium */ }
      this.emit();
    };
    pc.onconnectionstatechange = () => {
      if (this.peers.get(id) !== entry) return;
      entry.state = pc.connectionState;
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') this.drop(id);
      this.emit();
    };
    try {
      await pc.setRemoteDescription({ type: 'offer', sdp });
      await pc.setLocalDescription(await pc.createAnswer());
      await new Promise((resolve) => {
        if (pc.iceGatheringState === 'complete') { resolve(); return; }
        const t = setTimeout(resolve, 2000);
        pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') { clearTimeout(t); resolve(); } });
      });
      await window.api.phones.answer(id, pc.localDescription.sdp);
    } catch (e) {
      this.drop(id);
      window.api.phones.answer(id, { error: `The studio couldn't accept the camera: ${e.message}` });
    }
    this.emit();
  }

  setTally(id, live) { window.api.phones.command(id, { type: 'tally', live: !!live }); }
}
