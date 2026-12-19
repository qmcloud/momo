import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createLiveKitToken } from "../src/livekitToken.js";

function decodeSegment(segment: string): Record<string, any> {
  const padded = segment.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
}

test("createLiveKitToken signs an HS256 JWT with publisher grants", () => {
  const { token, expiresAt } = createLiveKitToken({
    apiKey: "devkey",
    apiSecret: "devsecret",
    room: "momo",
    identity: "ws-1",
    role: "publisher",
    ttlSec: 600,
    metadata: JSON.stringify({ wsId: "ws-1" }),
  });

  const parts = token.split(".");
  assert.equal(parts.length, 3);
  assert.deepEqual(decodeSegment(parts[0]), { alg: "HS256", typ: "JWT" });

  const payload = decodeSegment(parts[1]);
  assert.equal(payload.iss, "devkey");
  assert.equal(payload.sub, "ws-1");
  assert.equal(payload.video.room, "momo");
  assert.equal(payload.video.roomJoin, true);
  assert.equal(payload.video.canPublish, true);
  assert.equal(payload.video.canSubscribe, true);
  assert.equal(payload.video.hidden, false);
  assert.equal(payload.metadata, JSON.stringify({ wsId: "ws-1" }));
  assert.equal(payload.exp, expiresAt);
  assert.equal(expiresAt - payload.nbf, 605);

  const expectedSig = crypto
    .createHmac("sha256", "devsecret")
    .update(`${parts[0]}.${parts[1]}`)
    .digest("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
  assert.equal(parts[2], expectedSig);
});

test("createLiveKitToken subscriber role cannot publish and clamps TTL", () => {
  const { token, expiresAt } = createLiveKitToken({
    apiKey: "k",
    apiSecret: "s",
    room: "room-a",
    identity: "stage",
    role: "subscriber",
    ttlSec: 5,
    hidden: true,
  });
  const payload = decodeSegment(token.split(".")[1]);
  assert.equal(payload.video.canPublish, false);
  assert.equal(payload.video.canSubscribe, true);
  assert.equal(payload.video.hidden, true);
  assert.equal(payload.metadata, undefined);
  // 30s minimum
  assert.equal(expiresAt - payload.nbf, 35);

  const longLived = createLiveKitToken({
    apiKey: "k",
    apiSecret: "s",
    room: "room-a",
    identity: "stage",
    role: "subscriber",
    ttlSec: 10 * 24 * 3600,
  });
  const longPayload = decodeSegment(longLived.token.split(".")[1]);
  assert.equal(longLived.expiresAt - longPayload.nbf, 24 * 3600 + 5);
});

test("identical token inputs produce identical tokens within the same second", () => {
  const opts = {
    apiKey: "k",
    apiSecret: "s",
    room: "r",
    identity: "i",
    role: "subscriber" as const,
    ttlSec: 60,
  };
  const a = createLiveKitToken(opts);
  const b = createLiveKitToken(opts);
  assert.equal(a.token, b.token);
});
