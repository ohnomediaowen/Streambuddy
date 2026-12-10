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

  // OBS-style filters, applied in list order. Each type: defaults, and a builder returning
  // { input, output, set(params) }.
  static FILTERS = {
    noise_suppress: { label: 'Noise suppression', defaults: {}, inputOnly: true },
    noise_gate: { label: 'Noise gate', defaults: { close: -32, open: -26, attack: 25, hold: 200, release: 150 } },
    gain: { label: 'Gain', defaults: { db: 0 } },
    eq3: { label: '3-band EQ', defaults: { low: 0, mid: 0, high: 0 } },
    compressor: { label: 'Compressor', defaults: { ratio: 10, threshold: -18, attack: 6, release: 60, output: 0 } },
    limiter: { label: 'Limiter', defaults: { threshold: -6, release: 60 } },
  };

  // The gate runs as an AudioWorklet; until (or unless) it loads, gates pass audio through.
  loadWorklets() {
    if (this._worklets) return this._worklets;
    this._worklets = (this.ctx.audioWorklet
      ? this.ctx.audioWorklet.addModule(new URL('./gate-worklet.js', import.meta.url).href).then(() => { this.gateReady = true; })
      : Promise.reject(new Error('no AudioWorklet'))
    ).catch(() => { this.gateReady = false; });
    return this._worklets;
  }

  // The recorder that saves each source on its own (see stems.js) runs as a worklet too.
  loadStemWorklet() {
    if (this._stemLoad) return this._stemLoad;
    this._stemLoad = (this.ctx.audioWorklet
      ? this.ctx.audioWorklet.addModule(new URL('./pcm-worklet.js', import.meta.url).href).then(() => { this.stemReady = true; })
      : Promise.reject(new Error('no AudioWorklet'))
    ).catch(() => { this.stemReady = false; });
    return this._stemLoad;
  }

  _buildFilter(f) {
    const ac = this.ctx;
    const db = (v) => Math.pow(10, (Number(v) || 0) / 20);
    const p = { ...(AudioEngine.FILTERS[f.type] || {}).defaults, ...f };
    if (f.type === 'gain') {
      const g = ac.createGain();
      return { input: g, output: g, set: (q) => { g.gain.value = db(q.db); } };
    }
    if (f.type === 'eq3') {
      const lo = ac.createBiquadFilter(); lo.type = 'lowshelf'; lo.frequency.value = 250;
      const mid = ac.createBiquadFilter(); mid.type = 'peaking'; mid.frequency.value = 1500; mid.Q.value = 0.8;
      const hi = ac.createBiquadFilter(); hi.type = 'highshelf'; hi.frequency.value = 5000;
      lo.connect(mid); mid.connect(hi);
      return { input: lo, output: hi, set: (q) => { lo.gain.value = +q.low || 0; mid.gain.value = +q.mid || 0; hi.gain.value = +q.high || 0; } };
    }
    if (f.type === 'compressor' || f.type === 'limiter') {
      const c = ac.createDynamicsCompressor();
      const out = ac.createGain();
      c.connect(out);
      return {
        input: c, output: out,
        set: (q) => {
          c.knee.value = 0;
          c.threshold.value = Math.max(-100, Math.min(0, +q.threshold));
          c.release.value = Math.max(0.001, Math.min(1, (+q.release || 60) / 1000));
          if (f.type === 'limiter') { c.ratio.value = 20; c.attack.value = 0.001; out.gain.value = 1; }
          else { c.ratio.value = Math.max(1, Math.min(20, +q.ratio || 1)); c.attack.value = Math.max(0, Math.min(1, (+q.attack || 0) / 1000)); out.gain.value = db(q.output); }
        },
      };
    }
    if (f.type === 'noise_gate' && this.gateReady) {
      const n = new AudioWorkletNode(ac, 'cs-gate', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] });
      return {
        input: n, output: n,
        set: (q) => { for (const k of ['open', 'close', 'attack', 'hold', 'release']) n.parameters.get(k).value = +q[k]; },
      };
    }
    // Pass-through (noise suppression is done by the input device; a gate before its worklet loads).
    const g = ac.createGain();
    return { input: g, output: g, set: () => {} };
  }

  // node: an AudioNode (MediaStreamSource / MediaElementSource)
  // Chain per channel (like OBS):
  //   node → filters → mono → balance → sync delay → fader → meter
  //                                               fader → to stream (off for "monitor only")
  //                                               fader → monitor (headphones)
  attach(id, node) {
    this.detach(id);
    const ac = this.ctx;
    const head = ac.createGain();
    const tail = ac.createGain();
    const mono = ac.createGain();
    const pan = ac.createStereoPanner ? ac.createStereoPanner() : ac.createGain();
    const delay = ac.createDelay(20);
    const gain = ac.createGain();
    const analyser = ac.createAnalyser();
    analyser.fftSize = 1024;
    const toStream = ac.createGain();
    const monitor = ac.createGain();
    monitor.gain.value = 0;
    node.connect(head);
    head.connect(tail);
    tail.connect(mono); mono.connect(pan); pan.connect(delay); delay.connect(gain);
    gain.connect(analyser);
    gain.connect(toStream); toStream.connect(this.master);
    gain.connect(monitor);
    monitor.connect(this.monitorBus);
    const ch = { id, node, head, tail, mono, pan, delay, gain, analyser, toStream, monitor, filters: [], fkey: '', peak: 0, hold: 0 };
    this.channels.set(id, ch);
    if (this._props && this._props.has(id)) this.setProps(id, this._props.get(id));
    return ch;
  }

  detach(id) {
    const ch = this.channels.get(id);
    if (!ch) return;
    for (const n of [ch.node, ch.head, ch.tail, ch.mono, ch.pan, ch.delay, ch.gain, ch.toStream, ch.monitor, ...ch.filters.flatMap((f) => [f.input, f.output])]) {
      try { n.disconnect(); } catch (e) { /* ignore */ }
    }
    this.channels.delete(id);
  }

  // Advanced audio properties and filters for a source: { mono, balance (-1..1), syncMs, filters }.
  // Remembered, so a channel that attaches later (a camera that comes back) gets them too.
  setProps(id, props) {
    this._props = this._props || new Map();
    this._props.set(id, props);
    const ch = this.channels.get(id);
    if (!ch) return;
    const now = this.ctx.currentTime;
    // mono: fold to one channel, then spread back to both sides
    const m = !!props.mono;
    try { ch.mono.channelCount = m ? 1 : 2; ch.mono.channelCountMode = m ? 'explicit' : 'max'; ch.mono.channelInterpretation = 'speakers'; } catch (e) { /* ignore */ }
    if (ch.pan.pan) ch.pan.pan.setTargetAtTime(Math.max(-1, Math.min(1, +props.balance || 0)), now, 0.02);
    ch.delay.delayTime.setTargetAtTime(Math.max(0, Math.min(20, (+props.syncMs || 0) / 1000)), now, 0.01);
    const list = (props.filters || []).filter((f) => f && f.enabled !== false && AudioEngine.FILTERS[f.type]);
    if (list.some((f) => f.type === 'noise_gate') && !this.gateReady) this.loadWorklets().then(() => { if (this.gateReady) { ch.fkey = ''; this.setProps(id, this._props.get(id)); } });
    // Rebuild the chain only when its shape changes; parameter moves just update the nodes.
    const key = list.map((f) => `${f.id}:${f.type}`).join('|') + (this.gateReady ? '+g' : '');
    if (key !== ch.fkey) {
      try { ch.head.disconnect(); } catch (e) { /* ignore */ }
      for (const f of ch.filters) { try { f.output.disconnect(); } catch (e) { /* ignore */ } }
      ch.filters = list.map((f) => ({ ...this._buildFilter(f), id: f.id }));
      let prev = ch.head;
      for (const f of ch.filters) { prev.connect(f.input); prev = f.output; }
      prev.connect(ch.tail);
      ch.fkey = key;
    }
    list.forEach((f, i) => { const b = ch.filters[i]; if (b) b.set({ ...(AudioEngine.FILTERS[f.type] || {}).defaults, ...f }); });
  }

  // live = source is in the active scene (or global); volume 0..1 (can go to 2 for boost)
  // monitoring: 'off' | 'monitor' (hear it, not on stream) | 'both' (hear it and stream it)
  setLevel(id, { volume, muted, live, monitor, monitoring }) {
    const ch = this.channels.get(id);
    if (!ch) return;
    const mode = monitoring || (monitor ? 'both' : 'off');
    const g = muted || !live ? 0 : volume;
    const now = this.ctx.currentTime;
    ch.gain.gain.setTargetAtTime(g, now, 0.015);
    ch.toStream.gain.setTargetAtTime(mode === 'monitor' ? 0 : 1, now, 0.015);
    ch.target = { g, ts: mode === 'monitor' ? 0 : 1 };
    if (this.onLevel) this.onLevel(id, g, mode === 'monitor' ? 0 : 1);
    ch.monitor.gain.setTargetAtTime(mode === 'off' ? 0 : 1, now, 0.015);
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
