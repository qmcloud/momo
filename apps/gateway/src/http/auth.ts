import crypto from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

const DEFAULT_ALLOWED_ORIGINS = [
  "http://127.0.0.1:5173",
  "http://localhost:5173",
  "http://127.0.0.1:8787",
  "http://localhost:8787",
];

export type AuthLogLevel = "info" | "warn" | "error";

export interface GatewayAuthOptions {
  apiToken?: string;
  allowedOrigins?: string[];
  logger?: (level: AuthLogLevel, message: string) => void;
}

function parseOriginList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((item) => item.trim().replace(/\/+$/, ""))
    .filter(Boolean);
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const ha = crypto.createHash("sha256").update(a, "utf8").digest();
  const hb = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(ha, hb);
}

/**
 * Gateway HTTP/WS authentication + CORS/Origin policy.
 *
 * - `MOMO_API_TOKEN` empty -> legacy open behaviour (warn on boot).
 * - `MOMO_ALLOWED_ORIGINS` comma separated; defaults to local dev origins.
 * - `/api/health`, `/`, `/assets/*` are always public.
 * - Browser WebSocket upgrades without an Origin header (Node scripts / bridge) are allowed
 *   and authenticated with the API token when configured.
 */
export class GatewayAuth {
  readonly apiToken: string;
  readonly allowedOrigins: Set<string>;
  private readonly logger: (level: AuthLogLevel, message: string) => void;

  constructor(opts: GatewayAuthOptions = {}) {
    this.logger = opts.logger ?? (() => {});
    this.apiToken = (opts.apiToken ?? process.env.MOMO_API_TOKEN ?? "").trim();
    const envOrigins = parseOriginList(opts.allowedOrigins?.join(",") ?? process.env.MOMO_ALLOWED_ORIGINS);
    const origins = envOrigins.length > 0 ? envOrigins : DEFAULT_ALLOWED_ORIGINS;
    this.allowedOrigins = new Set(origins.map((o) => o.replace(/\/+$/, "")));
    if (!this.apiToken) {
      this.logger(
        "warn",
        "MOMO_API_TOKEN 未设置：/api/* 与 WS 升级不校验令牌（仅建议本地开发；生产请配置 MOMO_API_TOKEN）"
      );
    }
  }

  isPublicPath(pathname: string): boolean {
    return pathname === "/api/health" || pathname === "/" || pathname.startsWith("/assets/");
  }

  isOriginAllowed(origin: string | undefined, host?: string): boolean {
    // Non-browser clients (curl / node scripts / danmaku bridge) send no Origin header.
    if (!origin) return true;
    const normalized = origin.trim().replace(/\/+$/, "");
    if (this.allowedOrigins.has("*") || this.allowedOrigins.has(normalized)) return true;
    if (host) {
      // Requests originating from the gateway's own origin (e.g. built stage page served by gateway).
      if (normalized === `http://${host}` || normalized === `https://${host}`) return true;
    }
    return false;
  }

  corsHeaders(origin: string | undefined, host?: string): Record<string, string> {
    const headers: Record<string, string> = {
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Momo-Token",
      "Access-Control-Max-Age": "600",
      Vary: "Origin",
    };
    if (origin) {
      if (this.isOriginAllowed(origin, host)) headers["Access-Control-Allow-Origin"] = origin;
    } else {
      headers["Access-Control-Allow-Origin"] = "*";
    }
    return headers;
  }

  extractToken(req: IncomingMessage, query?: URLSearchParams): string {
    const auth = req.headers.authorization;
    if (typeof auth === "string" && auth.toLowerCase().startsWith("bearer ")) {
      return auth.slice(7).trim();
    }
    const headerToken = req.headers["x-momo-token"];
    if (typeof headerToken === "string" && headerToken.trim()) return headerToken.trim();
    const queryToken = query?.get("token");
    if (queryToken) return queryToken.trim();
    return "";
  }

  isAuthorized(req: IncomingMessage, query?: URLSearchParams): boolean {
    if (!this.apiToken) return true;
    const supplied = this.extractToken(req, query);
    if (!supplied) return false;
    return timingSafeStringEqual(supplied, this.apiToken);
  }

  /** Applies CORS headers and enforces Origin + token. Returns false when a response was already sent. */
  authorizeHttp(req: IncomingMessage, res: ServerResponse, pathname: string, query?: URLSearchParams): boolean {
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    const host = typeof req.headers.host === "string" ? req.headers.host : undefined;
    for (const [key, value] of Object.entries(this.corsHeaders(origin, host))) {
      res.setHeader(key, value);
    }
    if (origin && !this.isOriginAllowed(origin, host)) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "origin_not_allowed" }));
      return false;
    }
    if (this.isPublicPath(pathname)) return true;
    if (!this.isAuthorized(req, query)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
      return false;
    }
    return true;
  }

  authorizeUpgrade(req: IncomingMessage): { ok: boolean; status?: number; reason?: string } {
    const host = typeof req.headers.host === "string" ? req.headers.host : undefined;
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    if (origin && !this.isOriginAllowed(origin, host)) {
      return { ok: false, status: 403, reason: "origin_not_allowed" };
    }
    if (this.apiToken) {
      const query = new URL(req.url || "/", "http://127.0.0.1").searchParams;
      if (!this.isAuthorized(req, query)) {
        return { ok: false, status: 401, reason: "unauthorized" };
      }
    }
    return { ok: true };
  }
}

export function rejectUpgrade(socket: import("node:stream").Duplex, status: number, reason: string): void {
  const text = status === 401 ? "Unauthorized" : status === 403 ? "Forbidden" : "Bad Request";
  try {
    socket.write(
      `HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Type: application/json\r\n` +
        `Content-Length: ${Buffer.byteLength(JSON.stringify({ ok: false, error: reason }))}\r\n\r\n` +
        JSON.stringify({ ok: false, error: reason })
    );
  } catch {
    // socket already gone
  }
  socket.destroy();
}
