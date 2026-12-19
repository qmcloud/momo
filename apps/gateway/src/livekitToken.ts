import crypto from "node:crypto";

export interface LiveKitTokenOptions {
  apiKey: string;
  apiSecret: string;
  room: string;
  identity: string;
  name?: string;
  role: "publisher" | "subscriber";
  ttlSec?: number;
  hidden?: boolean;
  metadata?: string;
}

export interface LiveKitSignedToken {
  token: string;
  expiresAt: number;
}

function base64Url(input: Buffer | string): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

/**
 * HS256 LiveKit access token (https://docs.livekit.io/home/get-started/authentication/).
 * Implemented with node:crypto so the gateway does not need the livekit-server-sdk dependency.
 */
export function createLiveKitToken(opts: LiveKitTokenOptions): LiveKitSignedToken {
  const now = Math.floor(Date.now() / 1000);
  const ttl = Math.max(30, Math.min(24 * 3600, opts.ttlSec ?? 3600));
  const expiresAt = now + ttl;
  const header = { alg: "HS256", typ: "JWT" };
  const payload = {
    iss: opts.apiKey,
    sub: opts.identity,
    name: opts.name || opts.identity,
    nbf: now - 5,
    exp: expiresAt,
    ...(opts.metadata ? { metadata: opts.metadata } : {}),
    video: {
      roomJoin: true,
      room: opts.room,
      canPublish: opts.role === "publisher",
      canSubscribe: true,
      canPublishData: true,
      hidden: Boolean(opts.hidden),
    },
  };
  const signingInput = `${base64Url(JSON.stringify(header))}.${base64Url(JSON.stringify(payload))}`;
  const signature = crypto.createHmac("sha256", opts.apiSecret).update(signingInput).digest();
  return { token: `${signingInput}.${base64Url(signature)}`, expiresAt };
}
