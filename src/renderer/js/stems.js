// Records every audio source on its own, while Cue Stream records video. Each source is tapped after
// its filters, balance and sync delay but BEFORE its fader, so the post-production editor can mix them
// again. The live fader, mute and "on air" moves are kept as events so the mix you heard can be rebuilt.

export class StemRecorder {
  constructor({ audio, getSources }) {
    this.audio = audio;
    this.getSources = getSources || (() => ({}));
    this.taps = new Map();
    this.events = [];
    this.active = false;
    this.last = new Map();
    this.seq = 0;
  }

  get running() { return this.active; }

  async start() {
    if (this.active) return;
    const ac = this.audio.ctx;
    await this.audio.loadStemWorklet();
    if (!this.audio.stemReady) throw new Error('Audio recording worklet unavailable');
    const info = await window.api.stems.open({ sampleRate: ac.sampleRate, startWall: Date.now() });
    if (!info) throw new Error('Could not create the stems folder');
    this.folder = info.folder;
    this.t0 = ac.currentTime;
    this.sink = ac.createGain();
    this.sink.gain.value = 0;
    this.sink.connect(ac.destination);
    this.events = []; this.last.clear();
    this.active = true;
    this.audio.onLevel = (id, gain, toStream) => this._level(id, gain, toStream);
    this.scan();
    this.timer = setInterval(() => this.scan(), 1000);       // sources added while recording get their own file too
  }

  _ms() { return Math.round((this.audio.ctx.currentTime - this.t0) * 1000); }

  _level(id, gain, toStream) {
    if (!this.active) return;
    const prev = this.last.get(id);
    const g = Math.round(gain * 1000) / 1000;
    if (prev && prev.gain === g && prev.toStream === toStream) return;
    this.last.set(id, { gain: g, toStream });
    this.events.push({ t: this._ms(), id, gain: g, toStream });
  }

  scan() {
    if (!this.active) return;
    const srcs = this.getSources();
    for (const [id, ch] of this.audio.channels) {
      const tap = this.taps.get(id);
      const src = srcs[id];
      if (src && src.audio && src.audio.record === false) { if (tap) this._drop(id); continue; }   // switched off for recording
      if (tap && tap.ch === ch) continue;
      if (tap) this._drop(id);                              // the source was re-attached (a camera that came back)
      this._addTap(id, ch);
    }
  }

  _addTap(id, ch) {
    const ac = this.audio.ctx;
    const src = this.getSources()[id];
    const name = (src && src.name) || id;
    const node = new AudioWorkletNode(ac, 'cs-pcm', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] });
    const key = `${id}#${++this.seq}`;                      // a source that comes back later gets its own file
    const tap = { ch, node, ready: false, queue: [], name, key };
    this.taps.set(id, tap);
    node.port.onmessage = (e) => {
      if (!tap.ready) { tap.queue.push(e.data); return; }
      window.api.stems.chunk(key, e.data);
    };
    ch.delay.connect(node);
    node.connect(this.sink);
    const gain = ch.target ? ch.target.g : ch.gain.gain.value;     // the level it is heading to, not a point part-way through a ramp
    const toStream = ch.target ? ch.target.ts : (ch.toStream.gain.value > 0.5 ? 1 : 0);
    this._level(id, gain, toStream);
    window.api.stems.add({ id, key, name, kind: (src && src.type) || 'audio', offsetMs: this._ms() }).then(() => {
      tap.ready = true;
      for (const b of tap.queue) window.api.stems.chunk(key, b);
      tap.queue = [];
    });
  }

  _drop(id) {
    const tap = this.taps.get(id);
    if (!tap) return;
    this.taps.delete(id);
    try { tap.ch.delay.disconnect(tap.node); } catch (e) { /* already gone */ }
    try { tap.node.port.postMessage('stop'); } catch (e) { /* ignore */ }      // sends what is left
    setTimeout(() => { try { tap.node.disconnect(); } catch (e) { /* ignore */ } }, 300);
  }

  async stop() {
    if (!this.active) return null;
    this.active = false;
    clearInterval(this.timer);
    this.audio.onLevel = null;
    for (const tap of this.taps.values()) { try { tap.node.port.postMessage('stop'); } catch (e) { /* ignore */ } }
    await new Promise((r) => setTimeout(r, 250));            // let the last blocks arrive
    for (const tap of this.taps.values()) {
      if (!tap.ready) await new Promise((r) => setTimeout(r, 200));
      for (const b of tap.queue) window.api.stems.chunk(tap.key, b);
      tap.queue = [];
    }
    for (const id of [...this.taps.keys()]) { const tap = this.taps.get(id); this.taps.delete(id); try { tap.ch.delay.disconnect(tap.node); } catch (e) { /* ignore */ } try { tap.node.disconnect(); } catch (e) { /* ignore */ } }
    try { this.sink.disconnect(); } catch (e) { /* ignore */ }
    return window.api.stems.close({ events: this.events, scenes: [] });
  }
}
