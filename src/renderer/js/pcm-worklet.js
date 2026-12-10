// Streams one audio source's samples (stereo, interleaved) out of the audio thread so the main
// process can write them to a lossless file. Silence is sent as zeros, so the file never loses time.
class CsPcm extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frames = 4096;
    this.buf = new Float32Array(this.frames * 2);
    this.n = 0;
    this.stopped = false;
    this.port.onmessage = (e) => { if (e.data === 'stop') { this.flush(); this.stopped = true; } };
  }

  flush() {
    if (!this.n) return;
    const out = this.buf.slice(0, this.n * 2);
    this.n = 0;
    this.port.postMessage(out, [out.buffer]);
  }

  process(inputs) {
    if (this.stopped) return false;
    const input = inputs[0];
    const L = input && input[0];
    const R = input && (input[1] || input[0]);
    const len = 128;
    for (let i = 0; i < len; i++) {
      this.buf[this.n * 2] = L ? L[i] : 0;
      this.buf[this.n * 2 + 1] = R ? R[i] : 0;
      this.n++;
      if (this.n >= this.frames) this.flush();
    }
    return true;
  }
}
registerProcessor('cs-pcm', CsPcm);
