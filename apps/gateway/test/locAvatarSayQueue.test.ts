import test from "node:test";
import assert from "node:assert/strict";
import { LocAvatarSayQueue, MAX_SAY_QUEUE, MIN_SAY_INTERVAL_MS } from "../src/live/locAvatarSayQueue.js";

interface TimerHandle {
  id: number;
}

function createHarness(maxSize = 3, minIntervalMs = 1000) {
  // Real wall-clock epoch so `lastSentAt = 0` means "no previous send"
  let clock = 1_000_000;
  let timerId = 0;
  let scheduled: { id: number; at: number; fn: () => void } | null = null;
  const sent: Array<{ text: string; interrupt: boolean }> = [];
  const drops: Array<{ text: string; reason: string }> = [];

  const queue = new LocAvatarSayQueue({
    maxSize,
    minIntervalMs,
    now: () => clock,
    send: (text, interrupt) => {
      sent.push({ text, interrupt });
      return true;
    },
    onDrop: (item, reason) => drops.push({ text: item.text, reason }),
    setTimer: ((fn: () => void, ms: number) => {
      timerId += 1;
      scheduled = { id: timerId, at: clock + ms, fn };
      return { unref() {} } as unknown as NodeJS.Timeout;
    }) as LocAvatarSayQueue["setTimer"],
    clearTimer: (() => {
      scheduled = null;
    }) as LocAvatarSayQueue["clearTimer"],
  });

  const advance = (ms: number) => {
    clock += ms;
    while (scheduled && scheduled.at <= clock) {
      const current = scheduled;
      scheduled = null;
      current.fn();
    }
  };

  return { queue, sent, drops, advance, get clock() { return clock; } };
}

test("defaults match the live say pacing constants", () => {
  assert.equal(MIN_SAY_INTERVAL_MS, 2500);
  assert.equal(MAX_SAY_QUEUE, 6);
});

test("enqueue sends immediately when interval has elapsed", () => {
  const { queue, sent } = createHarness();
  const res = queue.enqueue("第一条", { priority: "chat" });
  assert.equal(res.accepted, true);
  assert.equal(res.sentImmediately, undefined);
  assert.equal(res.queueDepth, 0);
  assert.deepEqual(sent, [{ text: "第一条", interrupt: false }]);
});

test("pacing holds the next line until minInterval elapses", () => {
  const { queue, sent, advance } = createHarness(5, 1000);
  queue.enqueue("第一条", { priority: "chat" });
  queue.enqueue("第二条", { priority: "chat" });
  queue.enqueue("第三条", { priority: "chat" });

  assert.equal(sent.length, 1);
  assert.equal(queue.depth, 2);

  advance(999);
  assert.equal(sent.length, 1);
  advance(1);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].text, "第二条");
  assert.equal(queue.depth, 1);

  advance(1000);
  assert.equal(sent.length, 3);
  assert.equal(sent[2].text, "第三条");
  assert.equal(queue.depth, 0);
});

test("overflow drops the lowest-priority oldest item", () => {
  const { queue, sent, drops, advance } = createHarness(3, 1000);
  queue.enqueue("首发", { priority: "manual" }); // sent immediately, occupies pacing window
  // queue currently empty; fill 3 slots
  assert.equal(queue.enqueue("进场A", { priority: "enter" }).accepted, true);
  assert.equal(queue.enqueue("闲聊B", { priority: "chat" }).accepted, true);
  assert.equal(queue.enqueue("礼物C", { priority: "gift" }).accepted, true);
  assert.equal(queue.depth, 3);

  // 4th item overflows -> enterA is dropped
  const res = queue.enqueue("SC-D", { priority: "superchat" });
  assert.equal(res.accepted, true);
  assert.equal(res.dropped?.text, "进场A");
  assert.equal(queue.depth, 3);
  assert.equal(drops[0].reason, "overflow");

  // Higher priority items are sent first
  advance(1000);
  assert.equal(sent[sent.length - 1].text, "SC-D");
  advance(1000);
  assert.equal(sent[sent.length - 1].text, "礼物C");
  advance(1000);
  assert.equal(sent[sent.length - 1].text, "闲聊B");
});

test("interrupt clears pending items and sends immediately", () => {
  const { queue, sent, advance } = createHarness(5, 1000);
  queue.enqueue("第一条", { priority: "chat" });
  queue.enqueue("待播1", { priority: "chat" });
  queue.enqueue("待播2", { priority: "chat" });
  const res = queue.enqueue("紧急插播", { priority: "manual", interrupt: true });

  assert.equal(res.accepted, true);
  assert.equal(res.sentImmediately, true);
  assert.equal(res.queueDepth, 0);
  assert.equal(queue.depth, 0);
  assert.equal(queue.interruptedCount, 2);
  assert.equal(sent[sent.length - 1].text, "紧急插播");
  assert.equal(sent[sent.length - 1].interrupt, true);

  // No leftover items fire after the interrupt
  advance(5000);
  assert.equal(sent.length, 2);
});

test("blank text is rejected and reset clears the queue", () => {
  const { queue, sent } = createHarness(5, 1000);
  assert.equal(queue.enqueue("   ", { priority: "chat" }).accepted, false);
  queue.enqueue("a", { priority: "chat" });
  queue.enqueue("b", { priority: "chat" });
  assert.equal(queue.depth, 1);
  queue.reset();
  assert.equal(queue.depth, 0);
  assert.equal(sent.length, 1);
});
