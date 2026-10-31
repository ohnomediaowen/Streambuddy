// Audio mixer: every audio-capable source feeds a gain -> analyser chain into
// one master bus. The master bus is a MediaStream track that both canvases'
// outputs share. Monitoring (hearing a source yourself) is a separate path to
// the speakers, so it never changes what goes out on stream.

export class AudioEngine {
  constructor() {
    this.ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
    this.master = this.ctx.createGain();
    this.masterAnalyser = this.ctx.createAnalyser();
    this.masterAnalyser.fftSize = 1024;
    this.dest = this.ctx.createMediaStreamDestination();
    this.master.connect(this.masterAnalyser);
    this.master.connect(this.dest);
    this.monitorBus = this.ctx.createGain();
    this.monitorBus.connect(this.ctx.destination);
    this.channels = new Map();
    // a silent constant source keeps the track producing samples even with no inputs
    const silent = this.ctx.createConstantSource();
    silent.offset.value = 0;
    silent.connect(this.master);
    silent.start();
    this._buf = new Float32Array(1024);
  }

  resume() { if (this.ctx.state !== 'running') this.ctx.resume().catch(() => {}); }

  get track() { return this.dest.stream.getAudioTracks()[0]; }

  async setMonitorDevice(deviceId) {
    if (this.ctx.setSinkId) {
      try { await this.ctx.setSinkId(deviceId && deviceId !== 'default' ? deviceId : ''); } catch (e) { /* unsupported device */ }
    }
  }

  // Extra copies of the program mix (what goes out on stream) on other sound cards or Dante
  // channels, e.g. to feed a PA, a recorder or another room. Each runs on its own audio clock.
  // outs: [{ deviceId, label, channel }] where channel is the first of a pair (0 = outputs 1-2).
  async setProgramOutputs(outs) {
    const want = (outs || []).filter((o) => o && o.deviceId && o.enabled !== false);
    const key = JSON.stringify(want.map((o) => [o.deviceId, o.channel | 0, o.mono ? 1 : 0]));
    if (key === this._outKey) return this.programOutputs || [];
    this._outKey = key;
    for (const o of this.programOutputs || []) { try { await o.ctx.close(); } catch (e) { /* closed */ } }
    this.programOutputs = [];
    for (const o of want) {
      const entry = { ...o, ok: false, channels: 2, error: '' };
      try {
        const ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
        entry.ctx = ctx;
        if (!ctx.setSinkId) throw new Error('This system can’t choose audio devices');
        await ctx.setSinkId(o.deviceId === 'default' ? '' : o.deviceId);
        const dest = ctx.destination;
        const max = Math.max(2, dest.maxChannelCount || 2);
        entry.channels = max;
        try { dest.channelCount = max; dest.channelCountMode = 'explicit'; dest.channelInterpretation = max > 2 ? 'discrete' : 'speakers'; } catch (e) { /* device default */ }
        const src = ctx.createMediaStreamSource(this.dest.stream);
        const merger = ctx.createChannelMerger(max);
        merger.connect(dest);
        const first = Math.max(0, Math.min((o.channel | 0), max - (o.mono ? 1 : 2)));
        if (first !== (o.channel | 0)) entry.error = `This device has ${max} outputs; using ${first + 1}${o.mono ? '' : `–${first + 2}`}`;
        if (o.mono) {
          const g = ctx.createGain(); g.channelCount = 1; g.channelCountMode = 'explicit'; g.channelInterpretation = 'speakers';
          src.connect(g); g.connect(merger, 0, first);
        } else {
          const split = ctx.createChannelSplitter(2);
          src.connect(split);
          split.connect(merger, 0, first);
          split.connect(merger, 1, first + 1);
        }
        await ctx.resume().catch(() => {});
        entry.ok = true;
      } catch (e) { entry.error = e.message || String(e); }
      this.programOutputs.push(entry);
    }
    return this.programOutputs;
  }

  // node: an AudioNode (MediaStreamSource / MediaElementSource)
  attach(id, node) {
    this.detach(id);
    const gain = this.ctx.createGain();
    const analyser = this.ctx.createAnalyser();
    analyser.fftSize = 1024;
    const monitor = this.ctx.createGain();
    monitor.gain.value = 0;
    node.connect(gain);
    gain.connect(analyser);
    gain.connect(this.master);
    gain.connect(monitor);
    monitor.connect(this.monitorBus);
    const ch = { id, node, gain, analyser, monitor, peak: 0, hold: 0 };
    this.channels.set(id, ch);
    return ch;
  }

  detach(id) {
    const ch = this.channels.get(id);
    if (!ch) return;
    try { ch.node.disconnect(); } catch (e) { /* ignore */ }
    try { ch.gain.disconnect(); ch.monitor.disconnect(); } catch (e) { /* ignore */ }
    this.channels.delete(id);
  }

  // live = source is in the active scene (or global); volume 0..1 (can go to 2 for boost)
  setLevel(id, { volume, muted, live, monitor }) {
    const ch = this.channels.get(id);
    if (!ch) return;
    const g = muted || !live ? 0 : volume;
    const now = this.ctx.currentTime;
    ch.gain.gain.setTargetAtTime(g, now, 0.015);
    ch.monitor.gain.setTargetAtTime(monitor ? 1 : 0, now, 0.015);
  }

  // returns 0..1 meter value (peak, with fall-off), in a dB-ish scale
  meter(id) {
    const ch = id === '__master' ? { analyser: this.masterAnalyser, peak: this._mp || 0 } : this.channels.get(id);
    if (!ch) return 0;
    ch.analyser.getFloatTimeDomainData(this._buf);
    let peak = 0;
    for (let i = 0; i < this._buf.length; i++) { const v = Math.abs(this._buf[i]); if (v > peak) peak = v; }
    const db = peak > 0 ? 20 * Math.log10(peak) : -100;
    const norm = Math.max(0, Math.min(1, (db + 60) / 60));
    const shown = Math.max(norm, (ch.peak || 0) - 0.03);
    if (id === '__master') this._mp = shown; else ch.peak = shown;
    return shown;
  }
}
