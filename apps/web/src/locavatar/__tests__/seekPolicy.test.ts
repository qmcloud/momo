import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_PLAYOUT_CONFIG,
  decideSeekTarget,
  exceededResetBudget,
  getPlayoutConfig,
  shouldResetOnOverflow,
} from "../playoutPolicy.ts";

test("playout config matches mode latency targets and buffer ceilings", () => {
  const oneToOne = getPlayoutConfig("1v1");
  assert.equal(oneToOne.targetLatencySec, 1.0);
  assert.equal(oneToOne.maxBufferSec, 6);
  assert.equal(oneToOne.seekMarginSec, 0.5);
  assert.equal(oneToOne.minSeekIntervalMs, 2000);
  assert.equal(oneToOne.maxConsecutiveResets, 3);

  const live = getPlayoutConfig("live");
  assert.equal(live.targetLatencySec, 2.0);
  assert.equal(live.maxBufferSec, 10);
  assert.equal(live.seekMarginSec, DEFAULT_PLAYOUT_CONFIG.seekMarginSec);
  assert.equal(live.minSeekIntervalMs, 2000);

  // Returned configs are copies, not shared references
  live.targetLatencySec = 99;
  assert.equal(getPlayoutConfig("live").targetLatencySec, 2.0);
  assert.equal(DEFAULT_PLAYOUT_CONFIG.targetLatencySec, 1.0);
});

test("decideSeekTarget waits until latency exceeds target + margin", () => {
  const base = {
    bufferedStart: 10,
    bufferedEnd: 14,
    targetLatencySec: 1.0,
    seekMarginSec: 0.5,
    minSeekIntervalMs: 2000,
    lastSeekAt: 0,
    now: 10_000,
  };

  // latency 1.4 <= 1.0 + 0.5 -> no seek
  assert.equal(decideSeekTarget({ ...base, latencySec: 1.4 }), null);
  // Exactly at target + margin still no seek
  assert.equal(decideSeekTarget({ ...base, latencySec: 1.5 }), null);

  // latency 2.0 > 1.5 -> seek to bufferedEnd - target (13)
  const target = decideSeekTarget({ ...base, latencySec: 2.0 });
  assert.ok(target !== null);
  assert.ok(Math.abs(target - 13) < 1e-9);
});

test("decideSeekTarget rate limits seeks to one per minSeekIntervalMs", () => {
  const input = {
    latencySec: 2.5,
    bufferedStart: 10,
    bufferedEnd: 14,
    targetLatencySec: 1.0,
    seekMarginSec: 0.5,
    minSeekIntervalMs: 2000,
    lastSeekAt: 9_000,
    now: 10_000,
  };
  assert.equal(decideSeekTarget(input), null);
  assert.ok(decideSeekTarget({ ...input, now: 11_000 }) !== null);
});

test("decideSeekTarget clamps to buffered range and rejects invalid input", () => {
  const base = {
    bufferedStart: 10,
    bufferedEnd: 14,
    targetLatencySec: 1.0,
    seekMarginSec: 0.5,
    minSeekIntervalMs: 2000,
    lastSeekAt: 0,
    now: 10_000,
  };
  // No buffered range
  assert.equal(decideSeekTarget({ ...base, latencySec: 3, bufferedStart: 14, bufferedEnd: 14 }), null);
  // NaN latency
  assert.equal(decideSeekTarget({ ...base, latencySec: Number.NaN }), null);
  // Target would fall before bufferedStart -> clamped to bufferedStart, but only if it is ahead of currentTime
  const clamped = decideSeekTarget({ ...base, latencySec: 6, bufferedEnd: 10.2, bufferedStart: 10 });
  // currentTime = bufferedEnd - latency = 4.2, target = min(10.15, max(10, 9.2)) = 10
  assert.equal(clamped, 10);
  // Target capped to bufferedEnd - 0.05 when targetLatencySec is tiny
  const capped = decideSeekTarget({
    ...base,
    latencySec: 5,
    targetLatencySec: 0.01,
    seekMarginSec: 0.0,
  });
  assert.ok(capped !== null);
  assert.ok(Math.abs(capped - (14 - 0.05)) < 1e-9);
});

test("decideSeekTarget never seeks backwards", () => {
  // currentTime = 14 - 1.6 = 12.4; target = 13 > 12.4 -> seek forward ok.
  // If target would be <= currentTime, no seek (already at/behind live edge).
  const result = decideSeekTarget({
    latencySec: 1.6,
    bufferedStart: 12.9,
    bufferedEnd: 14,
    targetLatencySec: 1.0,
    seekMarginSec: 0.5,
    minSeekIntervalMs: 2000,
    lastSeekAt: 0,
    now: 1000,
  });
  // currentTime = 12.4, target = min(13.95, max(12.9, 13)) = 13 -> forward seek allowed
  assert.ok(result !== null && result > 12.4);
});

test("overflow and reset-budget thresholds", () => {
  assert.equal(shouldResetOnOverflow(480, 480), false);
  assert.equal(shouldResetOnOverflow(481, 480), true);

  assert.equal(exceededResetBudget(0, 3), false);
  assert.equal(exceededResetBudget(3, 3), false);
  assert.equal(exceededResetBudget(4, 3), true);
});
