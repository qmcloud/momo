import { execFileSync } from "node:child_process";
import type http from "node:http";
import path from "node:path";
import type {
  BrainBackend,
  DanmakuEvent,
  DanmakuType,
  LiveRoomStats,
  LocAvatarClientDiagnostics,
  ServerControlMessage,
  StageControlState,
  TransportMode,
  ViduActionQueueState,
  ViduSessionStatus,
} from "@momo/protocol";
import type { LocAvatarHub } from "../locAvatarClient.js";
import type { MossLiveClient } from "../mossClient.js";
import type { LocAvatarSayQueue, SayPriority } from "../live/locAvatarSayQueue.js";
import type { LiveLlmConfig, LiveLlmTiming } from "../live/liveLlmComposer.js";
import type { NormalizedDanmakuItem } from "../live/danmaku.js";
import type {
  LocalRtmpRelay,
  detectFfmpegCapabilities,
  isValidRtmpUrl,
  maskRtmpUrl,
  probeRtmpEndpoint,
} from "../rtmpRelay.js";

export interface LiveRouteDeps {
  repoRoot: string;
  port: number;
  readJsonBody: (req: http.IncomingMessage) => Promise<Record<string, any>>;
  broadcastJson: (msg: ServerControlMessage) => void;
  /** Backends (P1-1 per-mode selection). */
  oneToOneBackend: BrainBackend;
  liveBackend: BrainBackend;
  transport: TransportMode;
  /** Live LLM (P0-4): danmaku composition + instruct handling for LocAvatar. */
  locAvatarLiveUseLlm: boolean;
  liveLlmConfigured: boolean;
  liveLlmConfig: LiveLlmConfig;
  composeLiveLine: (input: {
    config: LiveLlmConfig;
    systemPrompt?: string;
    facts?: string[];
    directive?: string;
    onTiming?: (timing: LiveLlmTiming) => void;
  }) => Promise<string | null>;
  onLlmTiming: (timing: LiveLlmTiming) => void;
  // Observability
  refreshMetricsGauges: () => void;
  // Sessions
  getActiveMossClient: () => MossLiveClient | null;
  getActiveLiveMossClient: () => MossLiveClient | null;
  getCurrentViduStatus: () => ViduSessionStatus;
  getCurrentViduActions: () => ViduActionQueueState;
  // Live danmaku state
  getAutoReplyDanmaku: () => boolean;
  setAutoReplyDanmaku: (value: boolean) => void;
  getIdleChatterSec: () => number;
  setIdleChatterSeconds: (sec: number) => number;
  getLiveStats: () => LiveRoomStats;
  recentDanmaku: DanmakuEvent[];
  normalizeExternalDanmakuItem: (raw: Record<string, any>) => NormalizedDanmakuItem;
  ingestDanmaku: (
    raw: {
      user?: string;
      content?: string;
      danmakuType?: DanmakuType;
      gift?: string;
      count?: number;
      source?: string;
      interrupt?: boolean;
    },
    opts?: { targetClient?: MossLiveClient | null; replyNow?: boolean; allowAutoReply?: boolean }
  ) => DanmakuEvent;
  liveWebhookUrl: string;
  getStageControlState: () => StageControlState;
  updateStageControl: (patch: Partial<StageControlState>) => StageControlState;
  // LocAvatar
  locAvatarHub: LocAvatarHub;
  locAvatarLiveSayQueue: LocAvatarSayQueue;
  locAvatarLiveSubscribers: Set<number>;
  getLocAvatarLiveSystemPrompt: () => string;
  getLastLocAvatarClientStats: () => (LocAvatarClientDiagnostics & { wsId?: string; ts?: number }) | null;
  enqueueLocAvatarSay: (text: string, priority: SayPriority, interrupt?: boolean) => boolean;
  // RTMP relay (MOSS/Vidu local relay)
  envLiveRtmpUrl: string;
  resolveRequestedRtmpUrl: (input: { url?: string; server?: string; key?: string; useEnv?: boolean }) => string;
  detectFfmpegCapabilities: typeof detectFfmpegCapabilities;
  probeRtmpEndpoint: typeof probeRtmpEndpoint;
  isValidRtmpUrl: typeof isValidRtmpUrl;
  maskRtmpUrl: typeof maskRtmpUrl;
  localRtmpRelay: LocalRtmpRelay;
}

function sendJson(res: http.ServerResponse, status: number, body: Record<string, unknown>): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

/**
 * Handles `/api/live/*`, `/api/danmaku`, `/api/stage/*`, `/api/douyin/snippet` and `/api/rtmp/*`.
 * Returns true when the route was handled (response already sent or in-flight).
 */
export function handleLiveRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  urlObj: URL,
  deps: LiveRouteDeps
): boolean {
  const pathname = urlObj.pathname;

  if (pathname === "/api/live/status" && req.method === "GET") {
    const liveLocAvatar = deps.liveBackend === "locavatar";
    deps.refreshMetricsGauges();
    sendJson(res, 200, {
      ok: true,
      liveSessionActive: liveLocAvatar ? deps.locAvatarHub.isSessionOpen : Boolean(deps.getActiveMossClient()),
      liveModeActive: liveLocAvatar ? deps.locAvatarLiveSubscribers.size > 0 : Boolean(deps.getActiveLiveMossClient()),
      autoReplyDanmaku: deps.getAutoReplyDanmaku(),
      idleChatterSec: deps.getIdleChatterSec(),
      webhookUrl: deps.liveWebhookUrl,
      stats: deps.getLiveStats(),
      viduActions: deps.getCurrentViduActions(),
      recentDanmakuCount: deps.recentDanmaku.length,
      recentDanmaku: deps.recentDanmaku.slice(-20),
      brainBackend: deps.liveBackend,
      backends: { oneToOne: deps.oneToOneBackend, live: deps.liveBackend },
      transport: deps.transport,
      locAvatar: deps.locAvatarHub.getStatus(),
      locAvatarLlmMode: deps.locAvatarLiveUseLlm && deps.liveLlmConfigured,
      locAvatarClient: deps.getLastLocAvatarClientStats(),
    });
    return true;
  }

  if (pathname === "/api/live/idle" && req.method === "POST") {
    deps
      .readJsonBody(req)
      .then((body) => {
        const applied = deps.setIdleChatterSeconds(Number(body.idleChatterSec ?? body.seconds ?? 0));
        sendJson(res, 200, { ok: true, idleChatterSec: applied, stats: deps.getLiveStats() });
      })
      .catch((err) => sendJson(res, 400, { ok: false, error: String(err) }));
    return true;
  }

  if (pathname === "/api/danmaku" && req.method === "POST") {
    deps
      .readJsonBody(req)
      .then((body) => {
        const rawList: Array<Record<string, any>> = Array.isArray(body)
          ? body
          : Array.isArray(body.events)
          ? body.events
          : [body];
        const accepted: Array<{ id: string; status: string; danmakuType: DanmakuType }> = [];
        let skipped = 0;

        for (const entry of rawList) {
          if (!entry || typeof entry !== "object") continue;
          const norm = deps.normalizeExternalDanmakuItem(entry);
          if (norm.skip) {
            skipped += 1;
            continue;
          }
          if (!norm.content.trim() && norm.danmakuType === "chat") {
            if (rawList.length === 1) {
              sendJson(res, 400, { ok: false, error: "content/text is required" });
              return;
            }
            skipped += 1;
            continue;
          }
          const item = deps.ingestDanmaku(
            {
              user: norm.user,
              content: norm.content,
              danmakuType: norm.danmakuType,
              gift: norm.gift,
              count: norm.count,
              source: norm.source,
              interrupt: norm.interrupt,
            },
            { allowAutoReply: norm.autoReply }
          );
          accepted.push({ id: item.id, status: item.status, danmakuType: item.danmakuType });
        }

        const first = accepted[0];
        sendJson(res, 200, {
          ok: true,
          id: first?.id ?? null,
          status: first?.status ?? (skipped > 0 ? "throttled" : "empty"),
          acceptedCount: accepted.length,
          skippedCount: skipped,
          liveSessionActive: Boolean(deps.getActiveMossClient()),
        });
      })
      .catch((err) => sendJson(res, 400, { ok: false, error: String(err) }));
    return true;
  }

  if (pathname === "/api/stage/state" && req.method === "GET") {
    sendJson(res, 200, {
      ok: true,
      stageControl: deps.getStageControlState(),
      autoReplyDanmaku: deps.getAutoReplyDanmaku(),
      idleChatterSec: deps.getIdleChatterSec(),
      liveSessionActive: Boolean(deps.getActiveMossClient()),
      liveModeActive: Boolean(deps.getActiveLiveMossClient()),
      viduStatus: deps.getCurrentViduStatus(),
      viduActions: deps.getCurrentViduActions(),
      stats: deps.getLiveStats(),
    });
    return true;
  }

  if (pathname === "/api/stage/control" && req.method === "POST") {
    deps
      .readJsonBody(req)
      .then((body) => {
        if (typeof body.autoReplyDanmaku === "boolean") {
          deps.setAutoReplyDanmaku(body.autoReplyDanmaku);
        }
        if (typeof body.idleChatterSec === "number") {
          deps.setIdleChatterSeconds(body.idleChatterSec);
        }
        const next = deps.updateStageControl({
          fit: body.fit === "fill" ? "fill" : body.fit === "9x16" ? "9x16" : undefined,
          showAiLabel: typeof body.showAiLabel === "boolean" ? body.showAiLabel : undefined,
          showHud: typeof body.showHud === "boolean" ? body.showHud : undefined,
          presenting: typeof body.presenting === "boolean" ? body.presenting : undefined,
          lastCommand:
            body.command === "hangup" || body.command === "resubscribe" || body.command === "sync"
              ? body.command
              : undefined,
        });
        sendJson(res, 200, {
          ok: true,
          stageControl: next,
          autoReplyDanmaku: deps.getAutoReplyDanmaku(),
          idleChatterSec: deps.getIdleChatterSec(),
        });
      })
      .catch((err) => sendJson(res, 400, { ok: false, error: String(err) }));
    return true;
  }

  if (pathname === "/api/douyin/snippet" && req.method === "GET") {
    try {
      const scriptPath = path.join(deps.repoRoot, "scripts", "douyin-danmaku-bridge.mjs");
      const snippet = execFileSync(
        process.execPath,
        [scriptPath, "--browser-snippet", "--gateway", `http://127.0.0.1:${deps.port}`],
        { encoding: "utf-8", timeout: 4000 }
      );
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(snippet);
    } catch (err) {
      sendJson(res, 500, { ok: false, error: String(err) });
    }
    return true;
  }

  if (pathname === "/api/rtmp/config" && req.method === "GET") {
    const ffmpeg = deps.detectFfmpegCapabilities();
    sendJson(res, 200, {
      ok: true,
      hasEnvRtmp: deps.isValidRtmpUrl(deps.envLiveRtmpUrl),
      maskedEnvUrl: deps.envLiveRtmpUrl ? deps.maskRtmpUrl(deps.envLiveRtmpUrl) : "",
      ffmpeg,
      relay: deps.localRtmpRelay.status,
    });
    return true;
  }

  if (pathname === "/api/rtmp/probe" && req.method === "POST") {
    deps
      .readJsonBody(req)
      .then(async (body) => {
        const target = deps.resolveRequestedRtmpUrl({
          url: typeof body.url === "string" ? body.url : undefined,
          server: typeof body.server === "string" ? body.server : undefined,
          key: typeof body.key === "string" ? body.key : undefined,
          useEnv: Boolean(body.useEnv),
        });
        const result = await deps.probeRtmpEndpoint(target);
        sendJson(res, result.ok ? 200 : 400, result as unknown as Record<string, unknown>);
      })
      .catch((err) => sendJson(res, 400, { ok: false, error: String(err) }));
    return true;
  }

  if (pathname === "/api/rtmp/stop" && req.method === "POST") {
    deps
      .localRtmpRelay.stop("http_stop")
      .then(() => sendJson(res, 200, { ok: true, relay: deps.localRtmpRelay.status }))
      .catch((err) => sendJson(res, 500, { ok: false, error: String(err) }));
    return true;
  }

  if ((pathname === "/api/live/speak" || pathname === "/api/live/instruct") && req.method === "POST") {
    deps
      .readJsonBody(req)
      .then(async (body) => {
        const isSpeak = pathname === "/api/live/speak";
        const text = String(isSpeak ? body.speech || body.text || "" : body.instructions || body.text || "").trim();
        if (deps.liveBackend === "locavatar" && !deps.getActiveMossClient()) {
          if (!text) {
            sendJson(res, 400, { ok: false, error: isSpeak ? "speech is required" : "instructions is required" });
            return;
          }
          if (isSpeak) {
            const ok = deps.locAvatarHub.say(text, Boolean(body.interrupt));
            sendJson(
              res,
              ok ? 200 : 409,
              ok ? { ok: true, backend: "locavatar", mode: "say" } : { ok: false, error: "LocAvatar session is not active" }
            );
            return;
          }
          // LocAvatar has no instruction channel: require live LLM mode and never read instructions verbatim.
          if (deps.locAvatarLiveUseLlm && deps.liveLlmConfigured) {
            if (!deps.locAvatarHub.isSessionOpen) {
              sendJson(res, 409, { ok: false, error: "LocAvatar session is not active" });
              return;
            }
            const line = await deps.composeLiveLine({
              config: deps.liveLlmConfig,
              systemPrompt: deps.getLocAvatarLiveSystemPrompt(),
              directive: text,
              onTiming: deps.onLlmTiming,
            });
            if (!line) {
              sendJson(res, 502, { ok: false, error: "live LLM compose failed or timed out" });
              return;
            }
            deps.enqueueLocAvatarSay(line, "manual", Boolean(body.interrupt));
            sendJson(res, 200, { ok: true, backend: "locavatar", mode: "llm_instruct", line });
            return;
          }
          sendJson(res, 501, {
            ok: false,
            error: "instruct requires MOSS backend or live LLM mode (LOCAVATAR_LIVE_USE_LLM + LOCAVATAR_LLM_*)",
          });
          return;
        }
        const client = deps.getActiveMossClient();
        if (!client) {
          sendJson(res, 409, { ok: false, error: "No active MOSS-Live session" });
          return;
        }
        if (!text) {
          sendJson(res, 400, { ok: false, error: isSpeak ? "speech is required" : "instructions is required" });
          return;
        }
        const eventId = client.createResponse(
          isSpeak
            ? { speech: text, interrupt: Boolean(body.interrupt), eventId: body.eventId }
            : { instructions: text, interrupt: Boolean(body.interrupt), eventId: body.eventId }
        );
        sendJson(res, 200, { ok: true, eventId });
      })
      .catch((err) => sendJson(res, 400, { ok: false, error: String(err) }));
    return true;
  }

  if (pathname === "/api/live/cancel" && req.method === "POST") {
    deps
      .readJsonBody(req)
      .then((body) => {
        if (deps.liveBackend === "locavatar" && !deps.getActiveMossClient()) {
          deps.locAvatarLiveSayQueue.reset();
          const ok = deps.locAvatarHub.cancel();
          sendJson(res, ok ? 200 : 409, ok ? { ok: true, backend: "locavatar" } : { ok: false, error: "LocAvatar session is not active" });
          return;
        }
        const client = deps.getActiveMossClient();
        if (!client) {
          sendJson(res, 409, { ok: false, error: "No active MOSS-Live session" });
          return;
        }
        client.cancelResponse({
          runId: body.runId ? String(body.runId) : undefined,
          eventId: body.eventId ? String(body.eventId) : undefined,
        });
        sendJson(res, 200, { ok: true });
      })
      .catch((err) => sendJson(res, 400, { ok: false, error: String(err) }));
    return true;
  }

  return false;
}
