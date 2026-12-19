import type http from "node:http";
import type { BrainBackend, LocAvatarSessionStatus, TransportMode } from "@momo/protocol";
import type { LocAvatarHub } from "../locAvatarClient.js";

export interface LocAvatarRouteDeps {
  hub: LocAvatarHub;
  readJsonBody: (req: http.IncomingMessage) => Promise<Record<string, any>>;
  resolveRequestedRtmpUrl: (input: { url?: string; server?: string; key?: string; useEnv?: boolean }) => string;
  isValidRtmpUrl: (url: string) => boolean;
  maskRtmpUrl: (url: string) => string;
  isRtmpHostAllowed: (url: string) => { ok: boolean; reason?: string };
  liveBackend: () => BrainBackend;
  transport: () => TransportMode;
  hasLiveKit: () => boolean;
  liveSubscriberCount: () => number;
  /** Detaches a specific WS subscription (releases owner lease when applicable). Returns true when released. */
  detachByWsId: (wsId: string, reason: string) => boolean;
  lastClientDiagnostics?: () => unknown;
}

function jsonResponse(res: http.ServerResponse, status: number, body: Record<string, unknown>): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

/**
 * Handles `/api/locavatar/*` HTTP routes.
 * Returns true when the route was handled (response already sent or in-flight).
 */
export function handleLocAvatarRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  urlObj: URL,
  deps: LocAvatarRouteDeps
): boolean {
  const pathname = urlObj.pathname;
  if (!pathname.startsWith("/api/locavatar/")) return false;

  if (pathname === "/api/locavatar/status" && req.method === "GET") {
    jsonResponse(res, 200, {
      ok: true,
      backend: deps.liveBackend(),
      transport: deps.transport(),
      hasLiveKit: deps.hasLiveKit(),
      status: deps.hub.getStatus(),
      subscribers: deps.hub.subscriberCount,
      liveSubscribers: deps.liveSubscriberCount(),
      clientDiagnostics: deps.lastClientDiagnostics?.() ?? null,
    });
    return true;
  }

  if (pathname === "/api/locavatar/say" && req.method === "POST") {
    deps
      .readJsonBody(req)
      .then((body) => {
        const text = String(body.text || body.speech || "").trim();
        if (!text) {
          jsonResponse(res, 400, { ok: false, error: "text is required" });
          return;
        }
        const ok = deps.hub.say(text, Boolean(body.interrupt));
        jsonResponse(
          res,
          ok ? 200 : 409,
          ok ? { ok: true, status: deps.hub.getStatus() } : { ok: false, error: "LocAvatar session is not active" }
        );
      })
      .catch((err) => jsonResponse(res, 400, { ok: false, error: String(err) }));
    return true;
  }

  if (pathname === "/api/locavatar/rtmp" && req.method === "POST") {
    deps
      .readJsonBody(req)
      .then(async (body) => {
        if (deps.liveBackend() !== "locavatar") {
          jsonResponse(res, 400, { ok: false, error: "BRAIN_BACKEND is not locavatar" });
          return;
        }
        const on = Boolean(body.on);
        const target = deps.resolveRequestedRtmpUrl({
          url: body.url,
          server: body.server,
          key: body.key,
          useEnv: on && !String(body.url || "").trim(),
        });
        if (on) {
          if (!deps.isValidRtmpUrl(target)) {
            jsonResponse(res, 400, {
              ok: false,
              error: "A valid rtmp(s) URL is required (or configure LIVE_RTMP_*)",
            });
            return;
          }
          const hostCheck = deps.isRtmpHostAllowed(target);
          if (!hostCheck.ok) {
            jsonResponse(res, 400, { ok: false, error: hostCheck.reason || "rtmp host not allowed" });
            return;
          }
        }
        const result = await deps.hub.setRtmp(on, target);
        jsonResponse(res, 200, {
          ok: true,
          on,
          maskedUrl: target ? deps.maskRtmpUrl(target) : "",
          result,
          status: deps.hub.getStatus(),
        });
      })
      .catch((err) => jsonResponse(res, 502, { ok: false, error: String(err) }));
    return true;
  }

  if (pathname === "/api/locavatar/close" && req.method === "POST") {
    deps
      .readJsonBody(req)
      .then(async (body) => {
        const forceGlobal = body.force === true;
        if (forceGlobal) {
          // Global GPU session shutdown requires an authenticated admin request
          // (token enforcement happens in the HTTP auth middleware).
          await deps.hub.shutdown();
          jsonResponse(res, 200, { ok: true, scope: "global", status: deps.hub.getStatus() });
          return;
        }
        const headerWsId = req.headers["x-momo-ws-id"];
        const wsId = String(body.wsId || (typeof headerWsId === "string" ? headerWsId : "") || "").trim();
        if (!wsId) {
          jsonResponse(res, 400, {
            ok: false,
            error: "wsId is required to release a subscription (or pass {force:true} for global close)",
          });
          return;
        }
        const released = deps.detachByWsId(wsId, "http_close");
        jsonResponse(res, 200, {
          ok: true,
          scope: "subscription",
          released,
          wsId,
          status: deps.hub.getStatus() as LocAvatarSessionStatus,
        });
      })
      .catch((err) => jsonResponse(res, 400, { ok: false, error: String(err) }));
    return true;
  }

  return false;
}
