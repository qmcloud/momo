import test from "node:test";
import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { GatewayAuth, rejectUpgrade } from "../src/http/auth.js";

function makeReq(headers: Record<string, string | undefined>, url = "/api/live/status"): IncomingMessage {
  return { headers, url } as unknown as IncomingMessage;
}

class FakeRes {
  status = 0;
  headers: Record<string, string> = {};
  body = "";
  setHeader(key: string, value: string) {
    this.headers[key.toLowerCase()] = value;
  }
  writeHead(status: number) {
    this.status = status;
  }
  end(body?: string) {
    if (body) this.body = body;
  }
  asServerResponse(): ServerResponse {
    return this as unknown as ServerResponse;
  }
}

test("open mode keeps legacy behaviour when no API token is configured", () => {
  const warnings: string[] = [];
  const auth = new GatewayAuth({ apiToken: "", logger: (level, msg) => warnings.push(`${level}:${msg}`) });
  assert.equal(auth.apiToken, "");
  assert.equal(auth.isAuthorized(makeReq({})), true);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /MOMO_API_TOKEN/);
});

test("token auth accepts Bearer, X-Momo-Token and query token", () => {
  const auth = new GatewayAuth({ apiToken: "s3cret" });
  assert.equal(auth.isAuthorized(makeReq({ authorization: "Bearer s3cret" })), true);
  assert.equal(auth.isAuthorized(makeReq({ authorization: "bearer s3cret" })), true);
  assert.equal(auth.isAuthorized(makeReq({ "x-momo-token": "s3cret" })), true);
  assert.equal(auth.isAuthorized(makeReq({}), new URLSearchParams("token=s3cret")), true);
  assert.equal(auth.isAuthorized(makeReq({ authorization: "Bearer wrong" })), false);
  assert.equal(auth.isAuthorized(makeReq({})), false);
});

test("authorizeHttp allows public paths without token and rejects unknown origins", () => {
  const auth = new GatewayAuth({ apiToken: "s3cret" });
  assert.equal(auth.isPublicPath("/api/health"), true);
  assert.equal(auth.isPublicPath("/"), true);
  assert.equal(auth.isPublicPath("/assets/app.js"), true);
  assert.equal(auth.isPublicPath("/api/live/status"), false);

  const publicRes = new FakeRes();
  assert.equal(auth.authorizeHttp(makeReq({}), publicRes.asServerResponse(), "/api/health"), true);
  assert.equal(publicRes.status, 0);

  const unauthorizedRes = new FakeRes();
  assert.equal(auth.authorizeHttp(makeReq({}), unauthorizedRes.asServerResponse(), "/api/live/status"), false);
  assert.equal(unauthorizedRes.status, 401);
  assert.match(unauthorizedRes.body, /unauthorized/);

  const evilRes = new FakeRes();
  const evilReq = makeReq({ origin: "https://evil.example", authorization: "Bearer s3cret" });
  assert.equal(auth.authorizeHttp(evilReq, evilRes.asServerResponse(), "/api/live/status"), false);
  assert.equal(evilRes.status, 403);
  assert.match(evilRes.body, /origin_not_allowed/);

  const okRes = new FakeRes();
  const okReq = makeReq({ origin: "http://127.0.0.1:5173", authorization: "Bearer s3cret" });
  assert.equal(auth.authorizeHttp(okReq, okRes.asServerResponse(), "/api/live/status"), true);
  assert.equal(okRes.headers["access-control-allow-origin"], "http://127.0.0.1:5173");
  assert.match(okRes.headers["access-control-allow-headers"], /Authorization/);
});

test("allowed origins can be overridden via explicit list or env", () => {
  const auth = new GatewayAuth({ apiToken: "t", allowedOrigins: ["https://studio.example/"] });
  assert.equal(auth.isOriginAllowed("https://studio.example"), true);
  assert.equal(auth.isOriginAllowed("https://studio.example/"), true);
  assert.equal(auth.isOriginAllowed("http://127.0.0.1:5173", "127.0.0.1:8787"), false);
  assert.equal(auth.isOriginAllowed("http://127.0.0.1:8787", "127.0.0.1:8787"), true);
  // Non-browser clients without Origin are allowed
  assert.equal(auth.isOriginAllowed(undefined), true);
});

test("authorizeUpgrade enforces origin whitelist and optional API token", () => {
  const auth = new GatewayAuth({ apiToken: "s3cret" });

  assert.deepEqual(auth.authorizeUpgrade(makeReq({}, "/ws")), {
    ok: false,
    status: 401,
    reason: "unauthorized",
  });
  assert.deepEqual(auth.authorizeUpgrade(makeReq({ authorization: "Bearer s3cret" }, "/ws")), { ok: true });
  assert.deepEqual(
    auth.authorizeUpgrade(makeReq({ authorization: "Bearer s3cret" }, "/ws?token=s3cret")),
    { ok: true }
  );
  assert.deepEqual(
    auth.authorizeUpgrade(makeReq({ origin: "https://evil.example", authorization: "Bearer s3cret" }, "/ws")),
    { ok: false, status: 403, reason: "origin_not_allowed" }
  );
  assert.deepEqual(
    auth.authorizeUpgrade(
      makeReq({ origin: "http://127.0.0.1:5173", authorization: "Bearer s3cret" }, "/ws")
    ),
    { ok: true }
  );
});

test("rejectUpgrade writes an HTTP error and destroys the socket", () => {
  const written: string[] = [];
  let destroyed = false;
  const socket = {
    write(chunk: string) {
      written.push(chunk);
    },
    destroy() {
      destroyed = true;
    },
  };
  rejectUpgrade(socket as unknown as import("node:stream").Duplex, 401, "unauthorized");
  assert.equal(destroyed, true);
  assert.match(written[0], /^HTTP\/1\.1 401 Unauthorized/);
  assert.match(written[0], /"error":"unauthorized"/);
});
