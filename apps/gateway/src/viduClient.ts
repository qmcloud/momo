import { EventEmitter } from "node:events";
import http from "node:http";
import https from "node:https";
import WebSocket from "ws";
import { HttpsProxyAgent } from "https-proxy-agent";
import type {
  ViduActionQueueItem,
  ViduActionQueueState,
  ViduCreditsSummary,
  ViduModel,
  ViduResolution,
  ViduRtcCredentials,
  ViduSessionStatus,
} from "@momo/protocol";

const TYPE_CONN_INIT = 1;
const TYPE_CONN_INIT_ACK = 2;
const TYPE_HANGUP = 5;
const TYPE_FORCE_HANGUP = 6;
const TYPE_INTERRUPT = 7;
const TYPE_INPUT_TEXT = 9; // Action / motion text cue (e.g. "向我挥手", "双手比心")
const TYPE_OUTPUT_TEXT = 10; // Spoken reply transcript synced to audio

const VIDU_PCM_RATE = 24000;
const VIDU_BYTES_PER_MS = (VIDU_PCM_RATE * 2) / 1000; // 48 bytes / ms (24kHz mono S16LE)
const VIDU_CHUNK_MS = 40;
const VIDU_CHUNK_BYTES = VIDU_BYTES_PER_MS * VIDU_CHUNK_MS; // 1920 bytes / 40ms

function redactKey(text: string, apiKey: string): string {
  if (!apiKey) return text;
  return text.split(apiKey).join("vda_***");
}

function isLoopbackBase(base: string): boolean {
  return /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/i.test(base) || /^wss?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/i.test(base);
}

export interface ViduApiConfig {
  apiKey: string;
  host?: string; // e.g. "api.vidu.cn"
  httpBaseUrl?: string; // optional override for local mock testing (e.g. "http://127.0.0.1:18801")
  wsBaseUrl?: string; // optional override for local mock testing (e.g. "ws://127.0.0.1:18801")
}

// Cache uploaded ssupload URIs per portrait cacheKey so we don't re-upload on every call
const uploadedUriCache = new Map<string, string>();

// IPv4 short-lived socket HTTP/HTTPS helper: immune to Node undici keep-alive / Happy Eyeballs
// TLS ECONNRESET drops behind macOS TUN Fake-IP (198.18.x.x) proxies!
function viduHttpRequest(
  urlStr: string,
  opts: {
    method: string;
    headers?: Record<string, string>;
    body?: Buffer | string;
    timeoutMs: number;
  }
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const isHttps = u.protocol === "https:";
    const mod = isHttps ? https : http;
    const bodyBuf =
      opts.body === undefined
        ? undefined
        : Buffer.isBuffer(opts.body)
        ? opts.body
        : Buffer.from(opts.body, "utf8");
    const reqHeaders: Record<string, string> = {
      ...(opts.headers || {}),
      Connection: "close",
    };
    if (bodyBuf !== undefined && !reqHeaders["Content-Length"] && !reqHeaders["content-length"]) {
      reqHeaders["Content-Length"] = String(bodyBuf.byteLength);
    }
    let settled = false;
    const finishErr = (e: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      reject(e);
    };
    const req = mod.request(
      u,
      {
        method: opts.method,
        headers: reqHeaders,
        family: 4,
        agent: false,
        timeout: opts.timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer | string) => {
          chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        });
        res.on("end", () => {
          if (settled) return;
          settled = true;
          clearTimeout(hardTimer);
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
        res.on("error", (err) => finishErr(err instanceof Error ? err : new Error(String(err))));
      }
    );
    const hardTimer = setTimeout(() => {
      req.destroy(new Error(`HTTP timeout after ${opts.timeoutMs}ms`));
    }, opts.timeoutMs + 500);
    req.on("timeout", () => {
      req.destroy(new Error(`HTTP socket timeout after ${opts.timeoutMs}ms`));
    });
    req.on("error", (err) => finishErr(err instanceof Error ? err : new Error(String(err))));
    if (bodyBuf !== undefined) {
      req.write(bodyBuf);
    }
    req.end();
  });
}

export class ViduApiClient {
  private apiKey: string;
  private httpBase: string;
  private wsBase: string;
  private creditsCache: { data: ViduCreditsSummary; fetchedAt: number } | null = null;
  private creditsInFlight: Promise<ViduCreditsSummary> | null = null;
  private avatarsCache: {
    data: Array<{ id: string; name: string; status: string; imageUri?: string; previewUrl?: string }>;
    fetchedAt: number;
  } | null = null;
  private avatarsInFlight: Promise<
    Array<{ id: string; name: string; status: string; imageUri?: string; previewUrl?: string }>
  > | null = null;
  private avatarImageCache = new Map<string, { buf: Buffer; contentType: string; fetchedAt: number }>();

  constructor(cfg: ViduApiConfig) {
    this.apiKey = cfg.apiKey;
    const host = cfg.host || "api.vidu.cn";
    this.httpBase = (cfg.httpBaseUrl || `https://${host}`).replace(/\/+$/, "");
    this.wsBase = (cfg.wsBaseUrl || `wss://${host}`).replace(/\/+$/, "");
  }

  get hasKey(): boolean {
    return Boolean(this.apiKey && !this.apiKey.includes("your_vidu_api_key"));
  }

  get wsOrigin(): string {
    return this.wsBase;
  }

  private headers(): Record<string, string> {
    return {
      Authorization: `Token ${this.apiKey}`,
      "Content-Type": "application/json",
    };
  }

  private async requestJson<T>(method: string, reqPath: string, body?: unknown, timeoutMs = 30000): Promise<T> {
    // Only idempotent GET requests auto-retry (handles macOS TUN/proxy transient TLS ECONNRESET).
    // Billable POST /live/s_avatar/component MUST NOT auto-retry blindly.
    const maxAttempts = method.toUpperCase() === "GET" ? 4 : 1;
    let lastErr: unknown = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const attemptTimeout = maxAttempts > 1 ? Math.min(timeoutMs, 10000) : timeoutMs;
      try {
        const res = await viduHttpRequest(`${this.httpBase}${reqPath}`, {
          method,
          headers: this.headers(),
          body: body !== undefined ? JSON.stringify(body) : undefined,
          timeoutMs: attemptTimeout,
        });
        const text = res.body.toString("utf8");
        if (res.status < 200 || res.status >= 300) {
          const err = new Error(`Vidu HTTP ${res.status}: ${redactKey(text.slice(0, 400), this.apiKey)}`);
          if (res.status >= 400 && res.status < 500) {
            throw err;
          }
          lastErr = err;
          if (attempt < maxAttempts) {
            await new Promise((r) => setTimeout(r, attempt * 350));
            continue;
          }
          throw err;
        }
        return (text ? JSON.parse(text) : {}) as T;
      } catch (err) {
        const msg = redactKey(err instanceof Error ? err.message : String(err), this.apiKey);
        if (/Vidu HTTP 4\d\d:/.test(msg)) {
          throw new Error(msg);
        }
        lastErr = new Error(msg);
        if (attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, attempt * 350));
          continue;
        }
        throw lastErr;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr || "Vidu request failed"));
  }

  async getCredits(forceRefresh = false): Promise<ViduCreditsSummary> {
    const now = Date.now();
    if (!forceRefresh && this.creditsCache && now - this.creditsCache.fetchedAt < 45_000) {
      return this.creditsCache.data;
    }
    if (this.creditsInFlight) return this.creditsInFlight;
    const job = (async () => {
      try {
        const data = await this.requestJson<{
          packages?: Array<{
            id?: string;
            name?: string;
            credit_remain?: number;
            credit_amount?: number;
            valid_to?: string;
          }>;
        }>("GET", "/ent/v2/credits?show_detail=true", undefined, 10000);
        const pkgs = (data.packages || []).map((p) => ({
          id: String(p.id || ""),
          name: String(p.name || ""),
          remain: Number(p.credit_remain || 0),
          amount: Number(p.credit_amount || 0),
          validTo: p.valid_to ? String(p.valid_to) : undefined,
        }));
        const totalRemain = pkgs.reduce((acc, p) => acc + p.remain, 0);
        const totalAmount = pkgs.reduce((acc, p) => acc + p.amount, 0);
        const summary: ViduCreditsSummary = { totalRemain, totalAmount, packages: pkgs };
        this.creditsCache = { data: summary, fetchedAt: Date.now() };
        return summary;
      } catch (err) {
        if (this.creditsCache) return this.creditsCache.data;
        throw err;
      } finally {
        this.creditsInFlight = null;
      }
    })();
    this.creditsInFlight = job;
    return job;
  }

  async listAvatars(
    forceRefresh = false
  ): Promise<Array<{ id: string; name: string; status: string; imageUri?: string; previewUrl?: string }>> {
    const now = Date.now();
    if (!forceRefresh && this.avatarsCache && now - this.avatarsCache.fetchedAt < 45_000) {
      return this.avatarsCache.data;
    }
    if (this.avatarsInFlight) return this.avatarsInFlight;
    const job = (async () => {
      try {
        const data = await this.requestJson<{
          items?: Array<{ id?: string; name?: string; status?: string; image_uri?: string }>;
        }>("GET", "/live/v1/avatars?pager.page=0&pager.pagesz=50", undefined, 10000);
        const items = (data.items || []).map((it) => {
          const id = String(it.id || "");
          const rawName = String(it.name || "").trim();
          const imageUri = it.image_uri ? String(it.image_uri) : undefined;
          return {
            id,
            name: rawName || (id ? `微度云端主播 #${id.slice(-4)}` : "微度云端主播"),
            status: String(it.status || ""),
            imageUri,
            previewUrl: id && imageUri ? `/api/vidu/avatar-image/${encodeURIComponent(id)}` : undefined,
          };
        });
        this.avatarsCache = { data: items, fetchedAt: Date.now() };
        return items;
      } catch (err) {
        if (this.avatarsCache) return this.avatarsCache.data;
        throw err;
      } finally {
        this.avatarsInFlight = null;
      }
    })();
    this.avatarsInFlight = job;
    return job;
  }

  async fetchAvatarImage(avatarId: string): Promise<{ buf: Buffer; contentType: string }> {
    const cleanId = String(avatarId || "").trim();
    if (!cleanId) throw new Error("missing avatarId");
    const cached = this.avatarImageCache.get(cleanId);
    if (cached && Date.now() - cached.fetchedAt < 10 * 60_000) {
      return { buf: cached.buf, contentType: cached.contentType };
    }
    let items = await this.listAvatars(false);
    let target = items.find((a) => a.id === cleanId);
    if (!target?.imageUri) {
      items = await this.listAvatars(true);
      target = items.find((a) => a.id === cleanId);
    }
    if (!target?.imageUri) {
      throw new Error(`Vidu avatar image not found: ${cleanId}`);
    }
    let lastErr: unknown = null;
    for (let attempt = 1; attempt <= 4; attempt++) {
      try {
        const res = await viduHttpRequest(target.imageUri, {
          method: "GET",
          timeoutMs: 12000,
        });
        if (res.status < 200 || res.status >= 300) {
          throw new Error(`OSS image HTTP ${res.status}`);
        }
        const buf = res.body;
        if (buf.byteLength < 64) throw new Error("OSS image too small");
        const ctHeader = res.headers["content-type"];
        const contentType = (Array.isArray(ctHeader) ? ctHeader[0] : ctHeader) || "image/jpeg";
        this.avatarImageCache.set(cleanId, { buf, contentType, fetchedAt: Date.now() });
        return { buf, contentType };
      } catch (err) {
        lastErr = err;
        if (attempt < 4) {
          await new Promise((r) => setTimeout(r, attempt * 350));
          continue;
        }
      }
    }
    throw new Error(redactKey(lastErr instanceof Error ? lastErr.message : String(lastErr), this.apiKey));
  }

  isImageCached(cacheKey?: string): boolean {
    return Boolean(cacheKey && uploadedUriCache.has(cacheKey));
  }

  async uploadImageBytes(buf: Buffer, contentType: string, cacheKey?: string): Promise<string> {
    if (cacheKey && uploadedUriCache.has(cacheKey)) {
      return uploadedUriCache.get(cacheKey)!;
    }
    let lastErr: unknown = null;
    // Free asset upload step: retry transient TLS/socket hiccups up to 3 times BEFORE any billable session is created!
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        // Step 1: create upload session
        const sess = await this.requestJson<{ id?: string; put_url?: string }>(
          "POST",
          "/tools/v2/files/uploads",
          { scene: "vidu" },
          30000
        );
        if (!sess.id || !sess.put_url) {
          throw new Error("Vidu upload init missing id or put_url");
        }
        // Step 2: direct PUT without Vidu Authorization header
        const putRes = await viduHttpRequest(sess.put_url, {
          method: "PUT",
          headers: { "Content-Type": contentType },
          body: buf,
          timeoutMs: 60000,
        });
        if (putRes.status < 200 || putRes.status >= 300) {
          throw new Error(`Vidu upload PUT failed: HTTP ${putRes.status}`);
        }
        const rawEtag = putRes.headers["etag"];
        const etag = String(Array.isArray(rawEtag) ? rawEtag[0] : rawEtag || "").replace(/^"|"$/g, "");
        if (!etag) throw new Error("Vidu upload PUT missing ETag header");
        // Step 3: finish upload -> returns ssupload URI
        const fin = await this.requestJson<{ uri?: string }>(
          "PUT",
          `/tools/v2/files/uploads/${encodeURIComponent(sess.id)}/finish`,
          { etag },
          30000
        );
        const uri = fin.uri || `ssupload:?id=${sess.id}`;
        if (cacheKey) uploadedUriCache.set(cacheKey, uri);
        return uri;
      } catch (err) {
        lastErr = err;
        if (attempt < 3) {
          await new Promise((r) => setTimeout(r, attempt * 800));
        }
      }
    }
    const msg = lastErr instanceof Error ? lastErr.message : String(lastErr);
    throw new Error(`人像素材上传失败（未创建计费会话，请重试）：${msg}`);
  }

  async createComponentSession(body: Record<string, any>): Promise<{
    live: { id: string; status: string; model?: string; resolution?: string; trace_id?: string };
    client_secret?: string;
    managed_rtc?: {
      provider?: string;
      app_id?: string;
      channel_id?: string;
      user_id?: string;
      token?: string;
      token_expire_at?: number | string;
    };
  }> {
    return await this.requestJson("POST", "/live/s_avatar/component", body, 60000);
  }

  async getLiveStatus(liveId: string): Promise<{ status: string; closeReason?: string }> {
    const res = await this.requestJson<{ live?: { status?: string; close_reason?: string } }>(
      "GET",
      `/live/v1/lives/${encodeURIComponent(liveId)}`,
      undefined,
      8000
    );
    return {
      status: String(res.live?.status || "unknown"),
      closeReason: res.live?.close_reason ? String(res.live.close_reason) : undefined,
    };
  }

  getApiKeyForWs(): string {
    return this.apiKey;
  }
}

interface QueuedPcmItem {
  runId: string;
  turnId: string;
  chunkId: string;
  pcm24k: Uint8Array;
  offset: number;
}

export interface ViduStartOptions {
  model: ViduModel;
  resolution?: ViduResolution;
  avatarId?: string;
  imageBuffer?: Buffer;
  imageMime?: string;
  imageCacheKey?: string;
  persona?: string;
  enableActionLib?: boolean;
  actionLibraryId?: string;
  enableRecording?: boolean;
  rtmpUrls?: string[];
}

export class ViduRealtimeSession extends EventEmitter {
  private api: ViduApiClient;
  private ws: WebSocket | null = null;
  private liveId = "";
  private connId = "";
  private seq = 0;
  private initOk = false;
  private closing = false;
  private cancelRequested = false;
  private cancelReason = "";
  private hangupSent = false;
  private stopPromise: Promise<void> | null = null;
  private recheckPromise: Promise<{ confirmed: boolean; status: string }> | null = null;
  private statusState: ViduSessionStatus = { phase: "idle" };
  private rtcCreds: ViduRtcCredentials | null = null;
  private unconfirmedLiveId = "";

  // Drift-corrected real-time 24kHz PCM pacer with turn-start jitter cushion & exact 40ms framing
  private queue: QueuedPcmItem[] = [];
  private endedTurns = new Map<string, string>(); // runId -> turnId waiting for final drain
  private playedMsByRun = new Map<string, number>();
  private pacerTimer: NodeJS.Timeout | null = null;
  private prerollTimer: NodeJS.Timeout | null = null;
  private pacerPrimedRunId = "";
  private prefillFramesRemaining = 0;
  private pacerEpochMs = 0;
  private pacerFedMs = 0;
  private monitorRunId = "";
  private monitorFrameSequence = 0;
  private static readonly PREROLL_TARGET_BYTES = VIDU_BYTES_PER_MS * 160; // 160ms jitter cushion at turn start
  private static readonly PREROLL_MAX_WAIT_MS = 200;
  private static readonly PREFILL_BURST_FRAMES = 3; // 3 frames @ 20ms fills Vidu's render jitter buffer cleanly
  private actionSeq = 0;
  private activeAction: ViduActionQueueItem | null = null;
  private actionQueue: ViduActionQueueItem[] = [];
  private recentActions: ViduActionQueueItem[] = [];
  private actionFinishTimer: NodeJS.Timeout | null = null;
  private static readonly ACTION_PACE_MS = 3800;
  private totalAudioBytes = 0;
  private activeRunId = "";

  constructor(api: ViduApiClient) {
    super();
    this.api = api;
  }

  get status(): ViduSessionStatus {
    return {
      ...this.statusState,
      audioFedSec: Number((this.totalAudioBytes / (VIDU_PCM_RATE * 2)).toFixed(2)),
    };
  }

  get isLive(): boolean {
    return this.statusState.phase === "live" && this.initOk && this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  get currentRtc(): ViduRtcCredentials | null {
    return this.rtcCreds;
  }

  private updateStatus(patch: Partial<ViduSessionStatus>): void {
    this.statusState = {
      ...this.statusState,
      ...patch,
      audioFedSec: Number((this.totalAudioBytes / (VIDU_PCM_RATE * 2)).toFixed(2)),
    };
    this.emit("status", this.statusState);
  }

  async start(opts: ViduStartOptions): Promise<{ liveId: string; model: string; rtc: ViduRtcCredentials }> {
    if (!this.api.hasKey) {
      throw new Error("VIDU_API_KEY 未配置，请在 .env 中填入有效密钥");
    }
    if (this.statusState.phase === "live" || this.statusState.phase === "creating" || this.statusState.phase === "connecting") {
      await this.stop("restart");
    }

    this.closing = false;
    this.cancelRequested = false;
    this.cancelReason = "";
    this.hangupSent = false;
    this.stopPromise = null;
    this.recheckPromise = null;
    this.initOk = false;
    this.seq = 0;
    this.totalAudioBytes = 0;
    this.queue = [];
    this.endedTurns.clear();
    this.playedMsByRun.clear();
    this.rtcCreds = null;
    this.unconfirmedLiveId = "";
    this.connId = `momo-${Date.now()}-${Math.floor(Math.random() * 10000)}`;

    const model: ViduModel = opts.model === "vidu-s3" ? "vidu-s3" : "vidu-s2";
    const resolution: ViduResolution = opts.resolution === "1080p" ? "1080p" : "720p";

    this.updateStatus({
      phase: "creating",
      model,
      resolution,
      message: `正在创建微度 ${model} 会话...`,
    });

    try {
      const body: Record<string, any> = {
        model,
        managed_rtc: {
          provider: "artc",
          ...(opts.enableRecording ? { enable_recording: true } : {}),
        },
      };

      if (model === "vidu-s3") {
        body.resolution = resolution;
        if (opts.persona && opts.persona.trim()) {
          body.persona = opts.persona.trim().slice(0, 4000);
        }
      }

      if (opts.avatarId && opts.avatarId.trim()) {
        body.avatar_id = opts.avatarId.trim();
      } else if (opts.imageBuffer) {
        const cached = this.api.isImageCached(opts.imageCacheKey);
        this.updateStatus({
          phase: "creating",
          model,
          resolution,
          message: cached
            ? `① 人像素材已预热命中，正在申请微度 ${model} 渲染节点...`
            : `① 正在上传主播人像素材至微度（免费预备，${Math.round(opts.imageBuffer.byteLength / 1024)}KB）...`,
        });
        this.emit(
          "log",
          "info",
          cached
            ? "✓ 命中已预热微度人像素材缓存，跳过重复上传"
            : `正在上传角色形象图至微度 (${Math.round(opts.imageBuffer.byteLength / 1024)}KB)...`
        );
        const uri = await this.api.uploadImageBytes(
          opts.imageBuffer,
          opts.imageMime || "image/jpeg",
          opts.imageCacheKey
        );
        if (this.cancelRequested) {
          this.emit("log", "warn", `微度在上传图片阶段已取消 (${this.cancelReason || "cancelled"})，未创建云端会话`);
          this.updateStatus({ phase: "idle", message: "创建已取消（未扣费）" });
          throw new Error("VIDU_START_CANCELLED");
        }
        body.image_uri = uri;
        this.updateStatus({
          phase: "creating",
          model,
          resolution,
          message: `② 人像就绪，正在启动微度 ${model} 云端渲染会话...`,
        });
      } else {
        throw new Error("缺少角色形象图或 avatar_id");
      }

      if (model === "vidu-s2" && opts.enableActionLib !== false) {
        body.action = {
          enabled: true,
          library_id: opts.actionLibraryId || "0",
        };
      }

      const validRtmp = (opts.rtmpUrls || [])
        .map((u) => u.trim())
        .filter((u) => /^rtmps?:\/\//i.test(u));
      if (validRtmp.length > 0) {
        body.rtmp_urls = validRtmp.slice(0, 5);
      }

      let resp;
      try {
        resp = await this.api.createComponentSession(body);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // Graceful fallback if default action library is forbidden on new account (same pattern as cyber-xiaoya-live)
        if (body.action && /action|library|forbidden|403|400/i.test(msg)) {
          this.emit("log", "warn", `动作库参数被拒绝 (${msg.slice(0, 100)})，自动降级为默认动作模式重试...`);
          delete body.action;
          resp = await this.api.createComponentSession(body);
        } else {
          throw err;
        }
      }

      const liveId = String(resp.live?.id || "");
      if (!liveId) {
        throw new Error("Vidu 创建会话未返回 live.id");
      }
      this.liveId = liveId;

      // Critical P0 fix: if user closed tab / cancelled while createComponentSession() was in flight,
      // immediately connect WS to send type=5 hangup and confirm platform terminal status!
      if (this.cancelRequested) {
        this.emit("log", "warn", `微度会话 ${liveId} 在取消后才创建返回，立即补发挂断 (type=5) 并核验终态...`);
        await this.abortLateCreatedSession(liveId, resp.client_secret, this.cancelReason || "aborted_during_create");
        throw new Error("VIDU_START_CANCELLED");
      }

      const effectiveModel = resp.live?.model || model;
      const mr = resp.managed_rtc || {};
      const rtc: ViduRtcCredentials = {
        source: "managed",
        provider: (mr.provider as ViduRtcCredentials["provider"]) || "artc",
        appId: String(mr.app_id || ""),
        channelId: String(mr.channel_id || ""),
        userId: String(mr.user_id || ""),
        token: String(mr.token || ""),
        expireAt: mr.token_expire_at,
      };
      this.rtcCreds = rtc;

      this.updateStatus({
        phase: "connecting",
        liveId,
        model: effectiveModel,
        resolution: resp.live?.resolution || resolution,
        message: `会话已建 (${liveId.slice(-8)})，正在初始化控制 WS...`,
      });
      this.emit("log", "info", `微度会话已创建 live_id=${liveId} (model=${effectiveModel}, rtc=${rtc.provider})`);

      await this.connectAndInitWs(liveId, resp.client_secret);

      if (this.cancelRequested) {
        this.emit("log", "warn", `微度控制连接就绪时已被取消，立即挂断会话 ${liveId}...`);
        await this.stop(this.cancelReason || "aborted_after_connect");
        throw new Error("VIDU_START_CANCELLED");
      }

      const startedAt = Date.now();
      this.updateStatus({
        phase: "live",
        liveId,
        model: effectiveModel,
        resolution: resp.live?.resolution || resolution,
        startedAt,
        message: `微度 ${effectiveModel} 实时渲染就绪`,
      });
      this.emit("log", "info", `✓ 微度控制连接就绪 (conn_init_ack=true)，下发 RTC 凭证至浏览器`);
      this.emit("rtc", { liveId, model: effectiveModel, rtc });
      return { liveId, model: effectiveModel, rtc };
    } catch (err) {
      const msg = redactKey(err instanceof Error ? err.message : String(err), this.api.getApiKeyForWs());
      if (msg === "VIDU_START_CANCELLED") {
        throw new Error(msg);
      }
      this.emit("log", "error", `微度启动失败: ${msg}`);
      if (this.liveId) {
        // A liveId already exists on platform; hang it up safely instead of stranding billing!
        await this.stop("start_failed_cleanup");
      } else {
        this.updateStatus({ phase: "error", message: msg });
        await this.cleanupWsOnly();
      }
      throw new Error(msg);
    }
  }

  private async abortLateCreatedSession(liveId: string, clientSecret: string | undefined, reason: string): Promise<void> {
    const runAbort = async () => {
      this.updateStatus({
        phase: "stopping",
        liveId,
        message: `正在清理迟到会话 (${liveId.slice(-8)})...`,
      });
      try {
        await this.connectAndInitWs(liveId, clientSecret, 6);
        if (!this.hangupSent && this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.hangupSent = true;
          this.sendSignal(TYPE_HANGUP, { hangup: { hangup_reason: reason } });
          this.emit("log", "info", `已向迟到会话 ${liveId} 补发挂断 (type=5, reason=${reason})`);
          await new Promise((r) => setTimeout(r, 150));
        }
      } catch (err) {
        if (!this.hangupSent && this.ws && this.ws.readyState === WebSocket.OPEN) {
          try {
            this.hangupSent = true;
            this.sendSignal(TYPE_HANGUP, { hangup: { hangup_reason: reason } });
            await new Promise((r) => setTimeout(r, 120));
          } catch {}
        }
        this.emit("log", "warn", `迟到会话补发挂断过程中出现提示: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        await this.cleanupWsOnly();
      }
      await this.confirmTerminalStatusAndFinish(liveId);
    };
    const task = runAbort().finally(() => {
      if (this.stopPromise === task) this.stopPromise = null;
    });
    this.stopPromise = task;
    await task;
  }

  private async connectAndInitWs(liveId: string, clientSecret?: string, maxInitRetries = 20): Promise<void> {
    const wsPath = `/live/v1/external-lives/${encodeURIComponent(liveId)}/stream`;
    const qs = new URLSearchParams({ conn_id: this.connId });
    if (clientSecret && isLoopbackBase(this.api.wsOrigin)) {
      qs.set("client_secret", clientSecret);
    }
    const url = `${this.api.wsOrigin}${wsPath}?${qs.toString()}`;
    const isLoopback = isLoopbackBase(url);
    const proxyUrl = !isLoopback ? process.env.HTTPS_PROXY || process.env.https_proxy : undefined;
    const agent = proxyUrl ? new HttpsProxyAgent(proxyUrl) : undefined;

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(url, {
        agent,
        headers: {
          Authorization: `Token ${this.api.getApiKeyForWs()}`,
        },
      });
      this.ws = ws;

      let settled = false;
      const fail = (err: Error) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      };

      ws.once("open", () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      });
      ws.once("error", (err) => fail(err));
      ws.once("unexpected-response", (_req, res) => {
        let body = "";
        res.on("data", (c) => (body += c.toString("utf8")));
        res.on("end", () => fail(new Error(`Vidu WS HTTP ${res.statusCode}: ${body.slice(0, 200)}`)));
      });
    });

    const ws = this.ws!;
    let ackResolve: ((ack: { success: boolean; error_code?: string; error_msg?: string }) => void) | null = null;

    ws.on("message", (raw: WebSocket.RawData, isBinary: boolean) => {
      if (isBinary) return;
      let msg: { type?: number; payload?: Record<string, any> };
      try {
        msg = JSON.parse(raw.toString("utf8"));
      } catch {
        return;
      }
      const t = msg.type;
      const p = msg.payload || {};
      if (t === TYPE_CONN_INIT_ACK) {
        const ack = p.conn_init_ack || {};
        if (ack.success) this.initOk = true;
        if (ackResolve) {
          const fn = ackResolve;
          ackResolve = null;
          fn({
            success: Boolean(ack.success),
            error_code: ack.error_code || "",
            error_msg: ack.error_msg || "",
          });
        }
      } else if (t === TYPE_FORCE_HANGUP) {
        const reason = String(p.hangup?.hangup_reason || "force_hangup");
        this.emit("log", "warn", `微度服务端强制挂断 (type=6, reason=${reason})`);
        this.stopPacer(true);
        this.closing = true;
        this.initOk = false;
        try {
          ws.close();
        } catch {}
        this.ws = null;
        this.updateStatus({ phase: "idle", message: `服务端结束会话 (${reason})` });
        this.emit("force_hangup", { reason });
      }
    });

    ws.on("close", (code, reasonBuf) => {
      const reason = reasonBuf.toString("utf8");
      this.stopPacer(true);
      this.initOk = false;
      this.ws = null;
      if (!this.closing) {
        this.emit("log", "warn", `微度 WS 意外断开 (code=${code}, reason=${reason || "none"})`);
        this.updateStatus({ phase: "idle", message: `连接已断开 (${code})` });
      }
    });

    ws.on("error", (err) => {
      const safe = redactKey(err.message, this.api.getApiKeyForWs());
      this.emit("log", "error", `微度 WS 错误: ${safe}`);
    });

    // Send type=1 conn_init, retrying on NOT_READY without reconnecting WS (per official Vidu spec!)
    let lastCode = "ack_timeout";
    for (let attempt = 1; attempt <= maxInitRetries; attempt++) {
      if (this.closing || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
        throw new Error("Vidu WS closed during conn_init");
      }
      const ackPromise = new Promise<{ success: boolean; error_code?: string; error_msg?: string }>((resolve) => {
        const t = setTimeout(() => {
          if (ackResolve) {
            ackResolve = null;
            resolve({ success: false, error_code: "ack_timeout" });
          }
        }, 1800);
        ackResolve = (ack) => {
          clearTimeout(t);
          resolve(ack);
        };
      });

      this.sendSignal(TYPE_CONN_INIT, { conn_init: { version: 1 } });
      const ack = await ackPromise;
      if (ack.success) return;
      lastCode = ack.error_code || "unknown";
      if (lastCode !== "NOT_READY" && lastCode !== "ack_timeout") {
        throw new Error(`Vidu conn_init 失败: ${lastCode} ${ack.error_msg || ""}`.trim());
      }
      await new Promise((r) => setTimeout(r, 1200));
    }
    throw new Error(`Vidu conn_init 多次未就绪 (${lastCode})`);
  }

  private sendSignal(type: number, payload: Record<string, any>): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.seq += 1;
    const envelope = {
      type,
      live_id: this.liveId,
      conn_id: this.connId,
      seq_id: this.seq,
      payload,
    };
    this.ws.send(JSON.stringify(envelope));
  }

  private clearPrerollTimer(): void {
    if (this.prerollTimer !== null) {
      clearTimeout(this.prerollTimer);
      this.prerollTimer = null;
    }
  }

  private getQueuedBytesForRun(runId: string): number {
    let total = 0;
    for (const q of this.queue) {
      if (q.runId === runId) total += Math.max(0, q.pcm24k.byteLength - q.offset);
    }
    return total;
  }

  // Enqueue 24kHz mono PCM S16LE chunk from MOSS-Live 1.1 -> jitter-buffered & paced in exact 40ms frames
  enqueuePcm(runId: string, turnId: string, chunkId: string, pcm24k: Uint8Array): void {
    if (!this.isLive || pcm24k.byteLength === 0) return;
    if (runId !== this.activeRunId) {
      this.activeRunId = runId;
      this.pacerPrimedRunId = "";
      this.clearPrerollTimer();
      if (!this.playedMsByRun.has(runId)) this.playedMsByRun.set(runId, 0);
    }
    this.queue.push({ runId, turnId, chunkId, pcm24k, offset: 0 });
    if (this.pacerPrimedRunId !== runId && !this.endedTurns.has(runId)) {
      if (this.getQueuedBytesForRun(runId) >= ViduRealtimeSession.PREROLL_TARGET_BYTES) {
        this.clearPrerollTimer();
        this.pacerPrimedRunId = runId;
        this.prefillFramesRemaining = ViduRealtimeSession.PREFILL_BURST_FRAMES;
        this.ensurePacerRunning();
      } else if (this.prerollTimer === null) {
        this.prerollTimer = setTimeout(() => {
          this.prerollTimer = null;
          if (!this.isLive || this.activeRunId !== runId) return;
          this.pacerPrimedRunId = runId;
          this.prefillFramesRemaining = ViduRealtimeSession.PREFILL_BURST_FRAMES;
          this.ensurePacerRunning();
        }, ViduRealtimeSession.PREROLL_MAX_WAIT_MS);
      }
      return;
    }
    this.ensurePacerRunning();
  }

  markTurnAudioDone(runId: string, turnId: string): void {
    const hasQueued = this.queue.some((q) => q.runId === runId);
    if (!hasQueued) {
      if (this.activeRunId === runId) this.clearPrerollTimer();
      this.emit("turn_fed", { runId, turnId });
      this.playedMsByRun.delete(runId);
    } else {
      this.endedTurns.set(runId, turnId);
      if (this.activeRunId === runId && this.pacerPrimedRunId !== runId) {
        this.clearPrerollTimer();
        this.pacerPrimedRunId = runId;
        this.prefillFramesRemaining = ViduRealtimeSession.PREFILL_BURST_FRAMES;
      }
      this.ensurePacerRunning();
    }
  }

  sendOutputText(content: string): void {
    if (!this.isLive) return;
    const text = content.trim();
    if (!text) return;
    this.sendSignal(TYPE_OUTPUT_TEXT, {
      text_msg: {
        msg_id: `out-${this.seq + 1}`,
        content: text.slice(0, 2000),
        timestamp: Date.now(),
      },
    });
  }

  get actionQueueState(): ViduActionQueueState {
    return {
      active: this.activeAction ? { ...this.activeAction } : null,
      queued: this.actionQueue.map((a) => ({ ...a })),
      recent: this.recentActions.slice(-8).map((a) => ({ ...a })),
    };
  }

  private emitActionState(): void {
    this.emit("actions", this.actionQueueState);
  }

  private clearActionTimer(): void {
    if (this.actionFinishTimer !== null) {
      clearTimeout(this.actionFinishTimer);
      this.actionFinishTimer = null;
    }
  }

  private dispatchNextQueuedAction(): void {
    this.clearActionTimer();
    if (!this.isLive) {
      this.activeAction = null;
      this.actionQueue = [];
      this.emitActionState();
      return;
    }
    if (this.activeAction) {
      this.activeAction.status = "done";
      this.recentActions.push({ ...this.activeAction });
      if (this.recentActions.length > 16) this.recentActions.splice(0, this.recentActions.length - 16);
      this.activeAction = null;
    }
    const next = this.actionQueue.shift();
    if (!next) {
      this.emitActionState();
      return;
    }
    this.startActionNow(next);
  }

  private startActionNow(item: ViduActionQueueItem): void {
    this.clearActionTimer();
    item.status = "running";
    this.activeAction = item;
    this.sendSignal(TYPE_INPUT_TEXT, {
      text_msg: {
        msg_id: item.id,
        content: item.text.slice(0, 500),
        timestamp: Date.now(),
      },
    });
    this.emit("log", "info", `🎭 微度动作指令 (type=9 · ${item.priority}): ${item.text}`);
    this.emitActionState();
    this.actionFinishTimer = setTimeout(() => {
      this.dispatchNextQueuedAction();
    }, ViduRealtimeSession.ACTION_PACE_MS);
  }

  sendActionText(
    content: string,
    opts?: { priority?: "high" | "normal"; source?: string }
  ): boolean {
    if (!this.isLive) return false;
    const text = content.trim();
    if (!text) return false;
    const priority = opts?.priority === "high" ? "high" : "normal";
    const item: ViduActionQueueItem = {
      id: `act-${Date.now()}-${++this.actionSeq}`,
      text,
      priority,
      source: opts?.source,
      ts: Date.now(),
      status: "queued",
    };

    if (!this.activeAction) {
      this.startActionNow(item);
      return true;
    }
    if (priority === "high") {
      // High-priority gift/VIP action preempts current action immediately while keeping queue ordered!
      this.activeAction.status = "done";
      this.recentActions.push({ ...this.activeAction });
      this.activeAction = null;
      this.startActionNow(item);
      return true;
    }
    if (this.actionQueue.length >= 6) {
      const dropped = this.actionQueue.shift();
      if (dropped) {
        dropped.status = "cancelled";
        this.recentActions.push(dropped);
      }
    }
    this.actionQueue.push(item);
    this.emit("log", "info", `🎭 动作已入队排队 (${this.actionQueue.length} 项待执行): ${text}`);
    this.emitActionState();
    return true;
  }

  /**
   * Cancel ONLY pending queued follow-up actions (cyber-xiaoya-live pattern):
   * lets the currently executing gesture finish naturally while guaranteeing queued actions never pop up later!
   */
  cancelQueuedActions(): number {
    const count = this.actionQueue.length;
    if (count === 0) return 0;
    for (const item of this.actionQueue) {
      item.status = "cancelled";
      this.recentActions.push({ ...item });
    }
    if (this.recentActions.length > 16) {
      this.recentActions.splice(0, this.recentActions.length - 16);
    }
    this.actionQueue = [];
    this.emit("log", "warn", `✋ 已撤销 ${count} 个排队中的后续微度动作（当前动作自然收尾）`);
    this.emitActionState();
    return count;
  }

  interrupt(runId?: string): { playedMs: number; sentSignal: boolean } {
    const targetRun = runId || this.activeRunId;
    const playedMs = Math.round(this.playedMsByRun.get(targetRun) || 0);
    const hasRunQueued = runId ? this.queue.some((q) => q.runId === runId) : this.queue.length > 0;
    const isActiveRun = !runId || this.activeRunId === runId || hasRunQueued || this.playedMsByRun.has(runId);

    // Also clear any queued follow-up gestures on barge-in so stale gestures don't fire during the next answer!
    this.cancelQueuedActions();
    if (this.activeAction) {
      this.clearActionTimer();
      this.activeAction.status = "cancelled";
      this.recentActions.push({ ...this.activeAction });
      this.activeAction = null;
      this.emitActionState();
    }

    if (runId) {
      this.queue = this.queue.filter((q) => q.runId !== runId);
      this.endedTurns.delete(runId);
      this.playedMsByRun.delete(runId);
      if (this.activeRunId === runId) {
        this.activeRunId = "";
        this.pacerPrimedRunId = "";
        this.prefillFramesRemaining = 0;
        this.clearPrerollTimer();
      }
    } else {
      this.queue = [];
      this.endedTurns.clear();
      this.playedMsByRun.clear();
      this.activeRunId = "";
      this.pacerPrimedRunId = "";
      this.prefillFramesRemaining = 0;
      this.clearPrerollTimer();
    }
    if (this.queue.length === 0) {
      this.stopPacer(false);
    }

    // Never send a stale type=7 that would wipe a newer turn already playing!
    if (this.isLive && isActiveRun) {
      this.sendSignal(TYPE_INTERRUPT, {});
      this.emit("pcm_interrupted");
      this.emit("log", "warn", `⚡ 微度实时打断 (type=7 audio_interrupted · 已喂 ${playedMs}ms)`);
      return { playedMs, sentSignal: true };
    }
    return { playedMs, sentSignal: false };
  }

  private ensurePacerRunning(): void {
    if (this.pacerTimer !== null) return;
    this.pacerEpochMs = performance.now();
    this.pacerFedMs = 0;
    this.pumpNextFrame();
  }

  private pumpNextFrame(): void {
    this.pacerTimer = null;
    if (!this.isLive || this.queue.length === 0) {
      return;
    }

    const headRunId = this.queue[0].runId;
    const headRunEnded = this.endedTurns.has(headRunId);
    const availForHead = this.getQueuedBytesForRun(headRunId);
    // Mid-turn: NEVER emit ragged partial <40ms (<1920B) fragments! Wait cleanly for next MOSS chunk
    // so Vidu always receives uniform 40ms PCM frames without mid-word clicks or jitter starvation.
    if (availForHead < VIDU_CHUNK_BYTES && !headRunEnded) {
      return;
    }

    // Build one uniform 40ms (1920B) real-time PCM frame (zero-padded cleanly only on final tail frame)
    const out = new Uint8Array(VIDU_CHUNK_BYTES);
    let filled = 0;
    const completedChunks: Array<{ runId: string; turnId: string; chunkId: string }> = [];

    while (filled < VIDU_CHUNK_BYTES && this.queue.length > 0 && this.queue[0].runId === headRunId) {
      const head = this.queue[0];
      const avail = head.pcm24k.byteLength - head.offset;
      const take = Math.min(VIDU_CHUNK_BYTES - filled, avail);
      out.set(head.pcm24k.subarray(head.offset, head.offset + take), filled);
      head.offset += take;
      filled += take;
      const ms = take / VIDU_BYTES_PER_MS;
      this.playedMsByRun.set(head.runId, (this.playedMsByRun.get(head.runId) || 0) + ms);

      if (head.offset >= head.pcm24k.byteLength) {
        this.queue.shift();
        if (head.chunkId) {
          completedChunks.push({ runId: head.runId, turnId: head.turnId, chunkId: head.chunkId });
        }
      }
    }

    if (filled > 0 && this.ws && this.ws.readyState === WebSocket.OPEN) {
      // Send uniform 40ms (1920B) frame (trailing zero bytes only on final end-of-turn tail)
      this.ws.send(out);
      const firstOfRun = this.monitorRunId !== headRunId;
      this.monitorRunId = headRunId;
      this.emit("pcm_fed", out, this.monitorFrameSequence++ >>> 0, firstOfRun);
      this.totalAudioBytes += filled;
      const isPrefill = this.prefillFramesRemaining > 0;
      if (isPrefill) {
        this.prefillFramesRemaining -= 1;
        // Prefill Vidu's server jitter buffer at 2x speed (20ms/frame for first 3 frames = 120ms in 60ms)
        this.pacerFedMs += VIDU_CHUNK_MS * 0.5;
      } else {
        this.pacerFedMs += VIDU_CHUNK_MS;
      }
    }

    for (const c of completedChunks) {
      this.emit("chunk_fed", c);
      if (this.endedTurns.has(c.runId) && !this.queue.some((q) => q.runId === c.runId)) {
        const turnId = this.endedTurns.get(c.runId) || c.turnId;
        this.endedTurns.delete(c.runId);
        this.playedMsByRun.delete(c.runId);
        if (this.pacerPrimedRunId === c.runId) this.pacerPrimedRunId = "";
        this.emit("turn_fed", { runId: c.runId, turnId });
      }
    }

    if (this.queue.length > 0 && this.isLive) {
      const nextRunId = this.queue[0].runId;
      if (this.getQueuedBytesForRun(nextRunId) < VIDU_CHUNK_BYTES && !this.endedTurns.has(nextRunId)) {
        return;
      }
      const targetElapsed = this.pacerFedMs;
      const actualElapsed = performance.now() - this.pacerEpochMs;
      const waitMs = Math.max(8, Math.min(60, Math.round(targetElapsed - actualElapsed)));
      this.pacerTimer = setTimeout(() => this.pumpNextFrame(), waitMs);
    }
  }

  private stopPacer(clearQueues: boolean): void {
    this.clearPrerollTimer();
    if (this.pacerTimer !== null) {
      clearTimeout(this.pacerTimer);
      this.pacerTimer = null;
    }
    if (clearQueues) {
      this.queue = [];
      this.endedTurns.clear();
      this.playedMsByRun.clear();
      this.pacerPrimedRunId = "";
      this.prefillFramesRemaining = 0;
    }
  }

  private async cleanupWsOnly(): Promise<void> {
    this.stopPacer(true);
    this.clearActionTimer();
    this.activeAction = null;
    this.actionQueue = [];
    this.emitActionState();
    this.initOk = false;
    if (this.ws) {
      try {
        if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
          this.ws.close();
        }
      } catch {}
      this.ws = null;
    }
  }

  private static readonly TERMINAL_STATUSES = new Set(["ended", "closed", "stopped", "failed", "cancelled"]);

  private async confirmTerminalStatusAndFinish(liveId: string): Promise<{ confirmed: boolean; status: string }> {
    let lastStatus = "query_failed";
    if (liveId && this.api.hasKey) {
      const delays = [0, 500, 900, 1200];
      for (const d of delays) {
        if (d > 0) await new Promise((r) => setTimeout(r, d));
        try {
          const st = await this.api.getLiveStatus(liveId);
          lastStatus = (st.status || "unknown").toLowerCase();
          this.emit("log", "info", `微度会话终态核验 (${liveId.slice(-8)}): ${lastStatus}`);
          if (ViduRealtimeSession.TERMINAL_STATUSES.has(lastStatus)) {
            this.liveId = "";
            this.unconfirmedLiveId = "";
            this.rtcCreds = null;
            this.updateStatus({
              phase: "idle",
              liveId: undefined,
              lastLiveId: liveId,
              platformStatus: lastStatus,
              startedAt: undefined,
              message: `平台已确认停止计费 (${lastStatus})`,
            });
            return { confirmed: true, status: lastStatus };
          }
        } catch (err) {
          lastStatus = "query_failed";
          this.emit("log", "warn", `微度终态查询失败 (${liveId.slice(-8)}): ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    // Platform still returned on_live/ending or query failed -> DO NOT claim billing stopped!
    this.unconfirmedLiveId = liveId;
    this.liveId = "";
    this.rtcCreds = null;
    this.updateStatus({
      phase: "unconfirmed",
      liveId,
      lastLiveId: liveId,
      platformStatus: lastStatus,
      startedAt: undefined,
      message: `⚠ 停表待确认：平台状态为 ${lastStatus}，请点击「重查停表」或前往微度控制台核实`,
    });
    return { confirmed: false, status: lastStatus };
  }

  async recheckStopStatus(explicitLiveId?: string): Promise<{ confirmed: boolean; status: string }> {
    if (this.recheckPromise) return this.recheckPromise;
    if (this.stopPromise) {
      await this.stopPromise;
      if (this.statusState.phase === "idle") {
        return { confirmed: true, status: this.statusState.platformStatus || "ended" };
      }
    }
    const targetId = explicitLiveId || this.unconfirmedLiveId || this.liveId || this.statusState.lastLiveId || "";
    if (!targetId) {
      this.updateStatus({ phase: "idle", message: "无待确认会话" });
      return { confirmed: true, status: "none" };
    }
    const task = this.confirmTerminalStatusAndFinish(targetId).finally(() => {
      if (this.recheckPromise === task) this.recheckPromise = null;
    });
    this.recheckPromise = task;
    return task;
  }

  async stop(reason = "client_hangup"): Promise<void> {
    // Share a single in-flight stop task per session so concurrent moss_session_closed /
    // moss_idle / session_stop / ws_closed triggers NEVER send duplicate type=5 or double-poll!
    if (this.stopPromise) {
      return this.stopPromise;
    }

    this.cancelRequested = true;
    this.cancelReason = reason;

    // If still awaiting createComponentSession (no liveId yet), let start() see cancelRequested and clean up the late liveId!
    if (this.statusState.phase === "creating" && !this.liveId && !this.ws) {
      this.emit("log", "warn", `微度仍在创建中，已标记取消 (${reason})，收到会话编号后将自动补发挂断并核验终态`);
      this.updateStatus({ phase: "stopping", message: "正在取消微度创建..." });
      return;
    }

    if (this.statusState.phase === "idle" && !this.ws && !this.liveId && !this.unconfirmedLiveId) return;

    const prevLiveId = this.liveId || this.unconfirmedLiveId;
    this.closing = true;
    this.stopPacer(true);

    // Register stopPromise SYNCHRONOUSLY before any await so re-entrant callers join this exact task!
    const runStop = async () => {
      this.updateStatus({
        phase: "stopping",
        liveId: prevLiveId || undefined,
        message: "正在挂断微度并核验平台终态...",
      });

      if (!this.hangupSent && this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.hangupSent = true;
        try {
          this.sendSignal(TYPE_HANGUP, { hangup: { hangup_reason: reason } });
          this.emit("log", "info", `已向微度发送挂断指令 (type=5, reason=${reason})`);
        } catch {}
        await new Promise((r) => setTimeout(r, 150));
      }
      await this.cleanupWsOnly();

      if (prevLiveId) {
        await this.confirmTerminalStatusAndFinish(prevLiveId);
      } else {
        this.rtcCreds = null;
        this.updateStatus({
          phase: "idle",
          liveId: undefined,
          startedAt: undefined,
          message: "已停止（未建立云端会话）",
        });
      }
    };

    const task = runStop().finally(() => {
      if (this.stopPromise === task) this.stopPromise = null;
    });
    this.stopPromise = task;
    return task;
  }
}
