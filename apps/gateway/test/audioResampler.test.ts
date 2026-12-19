import test from "node:test";
import assert from "node:assert/strict";
import { generateTestTonePcm16, pcm16DurationMs, resamplePcm16Mono } from "../src/audioResampler.js";

function makePcm16(samples: number[]): Uint8Array {
  const out = new Uint8Array(samples.length * 2);
  const view = new DataView(out.buffer);
  samples.forEach((sample, i) => view.setInt16(i * 2, sample, true));
  return out;
}

function readPcm16(bytes: Uint8Array): number[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const samples: number[] = [];
  for (let i = 0; i < bytes.byteLength / 2; i++) samples.push(view.getInt16(i * 2, true));
  return samples;
}

test("resamplePcm16Mono passes through same-rate input", () => {
  const pcm = makePcm16([1, -1, 100, -100]);
  assert.equal(resamplePcm16Mono(pcm, 16000, 16000), pcm);
});

test("resamplePcm16Mono 48k -> 16k averages each 3-sample group", () => {
  const pcm = makePcm16([0, 30, 60, -30, 0, 30]);
  const out = resamplePcm16Mono(pcm, 48000, 16000);
  assert.equal(out.byteLength, 4);
  assert.deepEqual(readPcm16(out), [30, 0]);
});

test("resamplePcm16Mono 48k -> 16k drops trailing partial group", () => {
  const pcm = makePcm16([10, 10, 10, 20, 20]);
  const out = resamplePcm16Mono(pcm, 48000, 16000);
  assert.equal(out.byteLength, 2);
  assert.deepEqual(readPcm16(out), [10]);
});

test("resamplePcm16Mono linearly interpolates 8k -> 16k double length", () => {
  const pcm = makePcm16([0, 100, 200, 300]);
  const out = resamplePcm16Mono(pcm, 8000, 16000);
  assert.equal(out.byteLength, 16);
  assert.deepEqual(readPcm16(out), [0, 50, 100, 150, 200, 250, 300, 300]);
});

test("resamplePcm16Mono 24k -> 16k (2:3) keeps length ratio", () => {
  const pcm = makePcm16([0, 0, 0, 300, 300, 300]);
  const out = resamplePcm16Mono(pcm, 24000, 16000);
  assert.equal(out.byteLength, 8);
  assert.equal(readPcm16(out).length, 4);
});

test("resamplePcm16Mono handles empty/short input", () => {
  assert.equal(resamplePcm16Mono(new Uint8Array(0), 48000, 16000).byteLength, 0);
  const single = makePcm16([123]);
  // 48k fast path needs 3 samples per output; a single sample yields no output
  assert.equal(resamplePcm16Mono(single, 48000, 16000).byteLength, 0);
});

test("pcm16DurationMs computes duration from byte length", () => {
  // 20ms of 16k mono s16le = 640 bytes
  assert.equal(pcm16DurationMs(640, 16000), 20);
  assert.equal(pcm16DurationMs(32000, 16000), 1000);
});

test("generateTestTonePcm16 produces bounded samples at requested length", () => {
  const pcm = generateTestTonePcm16(0.1, 16000);
  assert.equal(pcm.byteLength, 1600 * 2);
  for (const sample of readPcm16(pcm)) {
    assert.ok(sample >= -32768 && sample <= 32767);
  }
});
