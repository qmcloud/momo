import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { LocAvatarHub } from "../src/locAvatarClient.js";
import type { LocAvatarClient, LocAvatarDialogue, LocAvatarHubOptions } from "../src/locAvatarClient.js";
import type { LocAvatarMediaMeta } from "@momo/protocol";

class FakeClient extends EventEmitter {
  bridgeUrl = "http://127.0.0.1:8894";
  open = false;
  connectCalls = 0;
  closeCalls = 0;
  lastDialogue: LocAvatarDialogue | null = null;
  connectDelayMs = 5;
  failNextConnect: Error | null = null;
  sayCalls: Array<{ text: string; interrupt: boolean }> = [];
  cancelCalls = 0;
  statusResponse: Record<string, unknown> = {};

  get isOpen(): boolean {
    return this.open;
  }

  async connect(dialogue: LocAvatarDialogue): Promise<void> {
    this.connectCalls += 1;
    this.lastDialogue = dialogue;
    await new Promise((resolve) => setTimeout(resolve, this.connectDelayMs));
    if (this.failNextConnect) {
      const err = this.failNextConnect;
      this.failNextConnect = null;
      throw err;
    }
    this.open = true;
    this.emit("open");
  }

  async closeSession(): Promise<void> {
    this.closeCalls += 1;
    this.open = false;
  }

  async refreshBridgeStatus(): Promise<Record<string, unknown>> {
    return this.statusResponse;
  }

  sendPcm16(_pcm: Uint8Array): boolean {
    return this.open;
  }

  say(text: string, interrupt = false): boolean {
    if (!this.open) return false;
    this.sayCalls.push({ text, interrupt });
    return true;
  }

  cancel(): boolean {
    if (!this.open) return false;
    this.cancelCalls += 1;
    return true;
  }

  async setRtmp(_on: boolean, _url = ""): Promise<Record<string, unknown>> {
    return { ok: true };
  }
}

function createHub(overrides: Partial<LocAvatarHubOptions> = {}) {
  const client = new FakeClient();
  const hub = new LocAvatarHub({
    bridgeUrl: client.bridgeUrl,
    language: "zh",
    engine: "vidu",
    subscriberGraceMs: 0,
    client: client as unknown as LocAvatarClient,
    ...overrides,
  });
  return { client, hub };
}

test("startSession is single-flight for concurrent callers with identical config", async (t) => {
  const { client, hub } = createHub();
  t.after(() => hub.shutdown());

  await Promise.all([
    hub.startSession({ language: "zh", engine: "vidu", systemPrompt: "persona" }),
    hub.startSession({ language: "zh", engine: "vidu", systemPrompt: "persona" }),
  ]);

  assert.equal(client.connectCalls, 1);
  assert.equal(hub.isSessionOpen, true);
  // Repeating the same config does not reconnect
  await hub.startSession({ language: "zh", engine: "vidu", systemPrompt: "persona" });
  assert.equal(client.connectCalls, 1);
  assert.equal(client.closeCalls, 0);
});

test("startSession restarts the bridge when dialogue config changes", async (t) => {
  const { client, hub } = createHub();
  t.after(() => hub.shutdown());

  await hub.startSession({ language: "zh", engine: "vidu" });
  await hub.startSession({ language: "en", engine: "vidu" });

  assert.equal(client.connectCalls, 2);
  assert.equal(client.closeCalls, 1);
  assert.equal(client.lastDialogue?.language, "en");
});

test("startSession failure surfaces error phase and rejects", async (t) => {
  const { client, hub } = createHub();
  t.after(() => hub.shutdown());
  client.failNextConnect = new Error("boom");

  await assert.rejects(() => hub.startSession({ language: "zh", engine: "vidu" }), /boom/);
  const status = hub.getStatus();
  assert.equal(status.phase, "error");
  assert.equal(status.lastError, "boom");
  // Subsequent start retries after the failed promise
  await hub.startSession({ language: "zh", engine: "vidu" });
  assert.equal(client.connectCalls, 2);
});

test("owner lease is exclusive and releasable", async (t) => {
  const { hub } = createHub();
  t.after(() => hub.shutdown());

  assert.equal(hub.owner, null);
  assert.equal(hub.claimOwner("ws-a"), true);
  assert.equal(hub.claimOwner("ws-a"), true);
  assert.equal(hub.claimOwner("ws-b"), false);
  assert.equal(hub.isOwner("ws-a"), true);
  assert.equal(hub.isOwner("ws-b"), false);
  assert.equal(hub.isOwner(null), false);

  assert.equal(hub.releaseOwner("ws-b"), false);
  assert.equal(hub.releaseOwner("ws-a"), true);
  assert.equal(hub.owner, null);
  assert.equal(hub.claimOwner("ws-b"), true);
  assert.equal(hub.owner, "ws-b");
});

test("shutdown emits closed, clears subscribers/owner and resets status", async (t) => {
  const { client, hub } = createHub();
  t.after(() => hub.shutdown());

  await hub.startSession({ language: "zh", engine: "vidu" });
  hub.claimOwner("ws-a");
  hub.subscribe(() => {});
  assert.equal(hub.subscriberCount, 1);
  assert.equal(hub.getStatus().sessionActive, true);

  let closed = 0;
  hub.on("closed", () => (closed += 1));
  await hub.shutdown();

  assert.equal(closed, 1);
  assert.equal(hub.subscriberCount, 0);
  assert.equal(hub.owner, null);
  assert.equal(hub.getStatus().phase, "idle");
  assert.equal(hub.getStatus().sessionActive, false);
  assert.equal(client.closeCalls, 1);
});

test("init is cached and replayed; media carries incrementing seq and epoch", async (t) => {
  const { client, hub } = createHub();
  t.after(() => hub.shutdown());

  await hub.startSession({ language: "zh", engine: "vidu" });
  assert.equal(hub.currentEpoch, 1);

  const first: Array<{ meta: LocAvatarMediaMeta; payload: Uint8Array }> = [];
  const subId = hub.subscribe((meta, payload) => first.push({ meta, payload }));

  client.emit("init", Buffer.from("init-seg"));
  client.emit("media", Buffer.from("frame-1"));

  assert.equal(first.length, 2);
  assert.equal(first[0].meta.isInit, true);
  assert.equal(first[0].meta.epoch, 1);
  assert.equal(Buffer.from(first[0].payload).toString(), "init-seg");
  assert.equal(first[1].meta.isInit, undefined);
  assert.equal(first[1].meta.seq, first[0].meta.seq + 1);
  assert.equal(first[1].meta.epoch, 1);

  // A later subscriber gets the cached init segment immediately
  const late: Array<{ meta: LocAvatarMediaMeta; payload: Uint8Array }> = [];
  hub.subscribe((meta, payload) => late.push({ meta, payload }));
  assert.equal(late.length, 1);
  assert.equal(late[0].meta.isInit, true);
  assert.equal(Buffer.from(late[0].payload).toString(), "init-seg");

  // Reconnect bumps epoch and resets init cache replay semantics
  client.open = false;
  await hub.startSession({ language: "zh", engine: "vidu" });
  assert.equal(hub.currentEpoch, 2);
  client.emit("init", Buffer.from("init-2"));
  assert.equal(first[first.length - 1].meta.epoch, 2);
  assert.equal(Buffer.from(first[first.length - 1].payload).toString(), "init-2");

  hub.unsubscribe(subId);
});

test("paused subscribers do not receive media fan-out", async (t) => {
  const { client, hub } = createHub();
  t.after(() => hub.shutdown());

  await hub.startSession({ language: "zh", engine: "vidu" });
  const receivedA: Uint8Array[] = [];
  const receivedB: Uint8Array[] = [];
  const subA = hub.subscribe((_meta, payload) => receivedA.push(payload));
  hub.subscribe((_meta, payload) => receivedB.push(payload));

  hub.setSubscriberPaused(subA, true);
  client.emit("init", Buffer.from("init"));
  client.emit("media", Buffer.from("frame"));
  assert.equal(receivedA.length, 0);
  assert.equal(receivedB.length, 2);

  hub.setSubscriberPaused(subA, false);
  client.emit("media", Buffer.from("frame-2"));
  assert.equal(receivedA.length, 1);
});

test("first_media fires once after init; last unsubscribe schedules close with grace", async (t) => {
  const { client, hub } = createHub();
  t.after(() => hub.shutdown());

  await hub.startSession({ language: "zh", engine: "vidu" });
  const firstMedia: number[] = [];
  hub.on("first_media", (ms: number) => firstMedia.push(ms));

  client.emit("init", Buffer.from("init"));
  client.emit("media", Buffer.from("f1"));
  client.emit("media", Buffer.from("f2"));
  assert.equal(firstMedia.length, 1);

  const subId = hub.subscribe(() => {});
  hub.unsubscribe(subId);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(client.closeCalls, 1);
  assert.equal(hub.getStatus().phase, "idle");
});

test("say/cancel require an open bridge session and setRtmp updates status", async (t) => {
  const { client, hub } = createHub();
  t.after(() => hub.shutdown());

  assert.equal(hub.say("hi"), false);
  assert.equal(hub.cancel(), false);

  await hub.startSession({ language: "zh", engine: "vidu" });
  assert.equal(hub.say("hi", true), true);
  assert.deepEqual(client.sayCalls, [{ text: "hi", interrupt: true }]);
  assert.equal(hub.cancel(), true);
  assert.equal(client.cancelCalls, 1);

  await hub.setRtmp(true, "rtmp://example/live/key");
  assert.equal(hub.getStatus().rtmpActive, true);
});

test("session_closed reports duration/cost and conflict is forwarded", async (t) => {
  const { client, hub } = createHub({ hourlyCostCny: 7.2 });
  t.after(() => hub.shutdown());

  const closedEvents: Array<{ reason: string; durationMs: number; costCny: number; hourlyCostCny: number }> = [];
  hub.on("session_closed", (evt) => closedEvents.push(evt));
  let conflicts = 0;
  hub.on("conflict", () => (conflicts += 1));

  await hub.startSession({ language: "zh", engine: "vidu" });
  assert.equal(hub.getStatus().sessionActive, true);
  assert.equal(typeof hub.getStatus().sessionDurationMs, "number");
  assert.equal(typeof hub.getSessionStats().currentDurationMs, "number");

  await new Promise((resolve) => setTimeout(resolve, 15));
  await hub.shutdown();

  assert.equal(closedEvents.length, 1);
  assert.equal(closedEvents[0].reason, "shutdown");
  assert.ok(closedEvents[0].durationMs >= 0);
  assert.equal(closedEvents[0].hourlyCostCny, 7.2);
  assert.ok(Math.abs(closedEvents[0].costCny - (closedEvents[0].durationMs / 3_600_000) * 7.2) < 1e-9);
  const stats = hub.getSessionStats();
  assert.equal(stats.sessionCloses, 1);
  assert.equal(stats.sessionOpen, false);
  // Second shutdown without an open session does not double-count
  await hub.shutdown();
  assert.equal(hub.getSessionStats().sessionCloses, 1);

  // conflict from the client surfaces on the hub and marks the phase as error
  client.emit("conflict", "busy");
  assert.equal(conflicts, 1);
  assert.equal(hub.getStatus().phase, "error");
});

test("optional bridge GPU telemetry is passed through in status", async (t) => {
  const { client, hub } = createHub();
  t.after(() => hub.shutdown());

  await hub.startSession({ language: "zh", engine: "vidu" });
  client.statusResponse = {
    queue_depth: 0,
    gpu_memory_used_mb: 1234,
    gpu_memory_total_mb: 32768,
    gpu_fps: 24.5,
  };
  await hub.refreshQueueDepth();
  const status = hub.getStatus();
  assert.equal(status.gpuMemoryUsedMb, 1234);
  assert.equal(status.gpuMemoryTotalMb, 32768);
  assert.equal(status.gpuFps, 24.5);

  // Absent fields stay undefined (bridge without patch 0006)
  client.statusResponse = {};
  await hub.refreshQueueDepth();
  assert.equal(hub.getStatus().gpuMemoryUsedMb, undefined);
  assert.equal(hub.getStatus().gpuFps, undefined);
});
