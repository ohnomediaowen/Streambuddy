// Noise gate, like OBS's: opens when the level rises above the open threshold, closes after it
// stays below the close threshold for the hold time. Attack/release smooth the change.
class CsGate extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'open', defaultValue: -26, minValue: -96, maxValue: 0, automationRate: 'k-rate' },
      { name: 'close', defaultValue: -32, minValue: -96, maxValue: 0, automationRate: 'k-rate' },
      { name: 'attack', defaultValue: 25, minValue: 0, maxValue: 10000, automationRate: 'k-rate' },
      { name: 'hold', defaultValue: 200, minValue: 0, maxValue: 10000, automationRate: 'k-rate' },
      { name: 'release', defaultValue: 150, minValue: 0, maxValue: 10000, automationRate: 'k-rate' },
    ];
  }

  constructor() {
    super();
    this.env = 0; // level follower (linear)
    this.gain = 0;
    this.isOpen = false;
    this.held = 0; // samples left to hold open
  }

  process(inputs, outputs, p) {
    const input = inputs[0];
    const output = outputs[0];
    if (!input || !input.length) return true;
    const sr = sampleRate;
    const open = Math.pow(10, p.open[0] / 20);
    const close = Math.pow(10, Math.min(p.close[0], p.open[0]) / 20);
    const atk = 1 / Math.max(1, (p.attack[0] / 1000) * sr);
    const rel = 1 / Math.max(1, (p.release[0] / 1000) * sr);
    const hold = (p.hold[0] / 1000) * sr;
    const decay = Math.exp(-1 / (0.01 * sr)); // 10 ms level detector
    const n = input[0].length;
    for (let i = 0; i < n; i++) {
      let peak = 0;
      for (let c = 0; c < input.length; c++) { const v = Math.abs(input[c][i]); if (v > peak) peak = v; }
      this.env = peak > this.env ? peak : this.env * decay;
      if (this.env >= open) { this.isOpen = true; this.held = hold; }
      else if (this.isOpen && this.env < close) { if (this.held > 0) this.held--; else this.isOpen = false; }
      this.gain = this.isOpen ? Math.min(1, this.gain + atk) : Math.max(0, this.gain - rel);
      for (let c = 0; c < output.length; c++) output[c][i] = (input[c] || input[0])[i] * this.gain;
    }
    return true;
  }
}

registerProcessor('cs-gate', CsGate);
