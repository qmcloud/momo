// Captures mono mic audio, downsamples accurately to 16kHz PCM S16LE,
// and emits 40ms (640-sample) chunks continuously (zeros when muted).
class MicCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetRate = 16000;
    this.chunkSamples = 640; // 40ms @ 16kHz
    this.outBuf = new Int16Array(this.chunkSamples);
    this.outIdx = 0;
    this.muted = false;
    this.srcFrac = 0;
    this.totalSamples16k = 0;

    this.port.onmessage = (e) => {
      if (e.data && typeof e.data.muted === "boolean") {
        this.muted = e.data.muted;
      }
      if (e.data && e.data.resetSamples) {
        this.totalSamples16k = 0;
      }
    };
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0]) return true;
    const ch = input[0];
    const ratio = sampleRate / this.targetRate;

    let pos = this.srcFrac;
    while (pos < ch.length) {
      const idx0 = Math.floor(pos);
      const idx1 = Math.min(ch.length - 1, idx0 + 1);
      const frac = pos - idx0;
      let val = this.muted ? 0 : ch[idx0] + (ch[idx1] - ch[idx0]) * frac;
      if (val > 1) val = 1;
      else if (val < -1) val = -1;
      this.outBuf[this.outIdx++] = val < 0 ? val * 32768 : val * 32767;
      this.totalSamples16k++;

      if (this.outIdx >= this.chunkSamples) {
        // Compute RMS for UI meter
        let sq = 0;
        for (let i = 0; i < this.chunkSamples; i++) {
          const s = this.outBuf[i] / 32768;
          sq += s * s;
        }
        const rms = Math.sqrt(sq / this.chunkSamples);
        const copy = new Int16Array(this.outBuf);
        this.port.postMessage(
          {
            pcmBuffer: copy.buffer,
            rms,
            captureSamples: this.totalSamples16k,
          },
          [copy.buffer]
        );
        this.outIdx = 0;
      }
      pos += ratio;
    }
    this.srcFrac = pos - ch.length;
    return true;
  }
}

registerProcessor("mic-capture-processor", MicCaptureProcessor);
