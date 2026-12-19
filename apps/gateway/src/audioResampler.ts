/**
 * Fast mono PCM S16LE resampler for real-time speech streaming.
 * Uses 3-tap boxcar decimation for exact 48kHz -> 16kHz (3:1),
 * and linear interpolation for any other rate ratio.
 */
export function resamplePcm16Mono(
  pcmBytes: Uint8Array,
  fromRate: number,
  toRate: number
): Uint8Array {
  if (fromRate === toRate || pcmBytes.byteLength < 2) {
    return pcmBytes;
  }
  const inSamples = Math.floor(pcmBytes.byteLength / 2);
  const inView = new DataView(pcmBytes.buffer, pcmBytes.byteOffset, inSamples * 2);

  // Fast path: 48000 -> 16000 (exact 3:1 with 3-sample average anti-aliasing)
  if (fromRate === 48000 && toRate === 16000) {
    const outSamples = Math.floor(inSamples / 3);
    const out = new Uint8Array(outSamples * 2);
    const outView = new DataView(out.buffer);
    for (let i = 0; i < outSamples; i++) {
      const base = i * 3;
      const s0 = inView.getInt16(base * 2, true);
      const s1 = inView.getInt16((base + 1) * 2, true);
      const s2 = inView.getInt16((base + 2) * 2, true);
      const avg = Math.round((s0 + s1 + s2) / 3);
      outView.setInt16(i * 2, Math.max(-32768, Math.min(32767, avg)), true);
    }
    return out;
  }

  const ratio = fromRate / toRate;
  const outSamples = Math.max(1, Math.floor(inSamples / ratio));
  const out = new Uint8Array(outSamples * 2);
  const outView = new DataView(out.buffer);

  for (let i = 0; i < outSamples; i++) {
    const srcPos = i * ratio;
    const idx0 = Math.min(inSamples - 1, Math.floor(srcPos));
    const idx1 = Math.min(inSamples - 1, idx0 + 1);
    const frac = srcPos - idx0;
    const s0 = inView.getInt16(idx0 * 2, true);
    const s1 = inView.getInt16(idx1 * 2, true);
    const val = Math.round(s0 + (s1 - s0) * frac);
    outView.setInt16(i * 2, Math.max(-32768, Math.min(32767, val)), true);
  }
  return out;
}

export function pcm16DurationMs(byteLength: number, sampleRate: number): number {
  const samples = byteLength / 2;
  return (samples / sampleRate) * 1000;
}

export function generateTestTonePcm16(durationSec = 2.4, sampleRate = 16000): Uint8Array {
  const totalSamples = Math.floor(durationSec * sampleRate);
  const out = new Uint8Array(totalSamples * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;
    // Speech-like amplitude envelope (syllable bursts) + pleasant chord
    const syllable = Math.max(0, Math.sin(2 * Math.PI * 3.2 * t) * 0.5 + 0.5);
    const fadeIn = Math.min(1, t / 0.08);
    const fadeOut = Math.min(1, (durationSec - t) / 0.12);
    const env = syllable * fadeIn * fadeOut * 0.25;
    const wave =
      0.6 * Math.sin(2 * Math.PI * 261.63 * t) +
      0.3 * Math.sin(2 * Math.PI * 329.63 * t) +
      0.1 * Math.sin(2 * Math.PI * 523.25 * t);
    const sample = Math.round(wave * env * 32767);
    view.setInt16(i * 2, Math.max(-32768, Math.min(32767, sample)), true);
  }
  return out;
}
