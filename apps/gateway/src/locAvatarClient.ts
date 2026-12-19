import { EventEmitter } from "node:events";
import { WebSocket } from "ws";
import type { LocAvatarMediaMeta, LocAvatarSessionStatus } from "@momo/protocol";

export interface LocAvatarDialogue {
  language?: string;
  engine?: string;
  size?: string;
  systemPrompt?: string;
  historyLimit?: number;
  llmEndpoint?: string;
  llmModel?: string;
  llmApiKey?: string;
}

export interface LocAvatarClientOptions {
  bridgeUrl: string;
  token?: string;
  language: string;
  engine: string;
  size?: string;
  llmEndpoint?: string;
  llmModel?: string;
  llmApiKey?: string;
  sampleRate?: number;
}

const MEDIA_MIME = 'video/mp4; codecs="avc1.42E01F, mp4a.40.2"';
const MAX_INIT_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_RECONNECT_ATTEMPTS = 5;
const RECONNECT_BACKOFF_MS = [1000, 2000, 5000] as const;
const QUEUE_REFRESH_DEBOUNCE_MS = 250;
const BRIDGE_STATUS_HEARTBEAT_MS = 5000;

function normalizeHttpBase(url: string): string {
  return url.replace(/\/+$/, "");
}

function toWsUrl(base: string, pathWithQuery: string): string {
  const httpBase = normalizeHttpBase(base);
  const wsBase = httpBase.replace(/^https:/i, "wss:").replace(/^http:/i, "ws:");
  return `${wsBase}${pathWithQuery}`;
}

const DIALOGUE_FIELDS: Array<keyof LocAvatarDialogue> = [
  "language",
  "engine",
  "size",
  "systemPrompt",
  "historyLimit",
  "llmEndpoint",
  "llmModel",
  "llmApiKey",
];

function dialogueEqual(a: LocAvatarDialogue, b: LocAvatarDialogue): boolean {
  return DIALOGUE_FIELDS.every((key) => (a[key] ?? "") === (b[key] ?? ""));
}

function configSignature(opts: LocAvatarClientOptions): string {
  return [
    opts.bridgeUrl,
    opts.language,
    opts.engine,
    opts.size ?? "",
    opts.llmEndpoint ?? "",
    opts.llmModel ?? "",
    opts.llmApiKey ?? "",
    String(opts.sampleRate ?? 16000),
  ].join("|");
}

/**
 * Low-level client for the LocAvatar bridge (`apps/web/server/vidu_live.py`, default :8894).
 * Handles: one WS stream per GPU session, PCM16 reframing to 20ms frames, fMP4 media
 * forwarding with init-segment capture, stage events and patched HTTP control endpoints
 * (say / session close / rtmp tee / token auth).
 */
export class LocAvatarClient extends EventEmitter {
  private readonly opts: LocAvatarClientOptions;
  private ws: WebSocket | null = null;
  private connectPromise: Promise<void> | null = null;
  private initSegment: Buffer | null = null;
  private initBuffer: Buffer = Buffer.alloc(0);
  private pcmPending: Buffer = Buffer.alloc(0);
  private readonly frameBytes: number;
  private currentDialogue: LocAvatarDialogue = {};
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;
  private reconnects = 0;
  private intentionalClose = false;

  constructor(opts: LocAvatarClientOptions) {
    super();
    this.opts = opts;
    const rate = opts.sampleRate && opts.sampleRate >= 8000 ? opts.sampleRate : 16000;
    // 20ms of mono s16le PCM
    this.frameBytes = Math.round((rate * 2) / 50);
  }

  get isOpen(): boolean {
    return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN);
  }

  get bridgeUrl(): string {
    return normalizeHttpBase(this.opts.bridgeUrl);
  }

  get sampleRate(): number {
    return this.opts.sampleRate && this.opts.sampleRate >= 8000 ? this.opts.sampleRate : 16000;
  }

  get reconnectCount(): number {
    return this.reconnects;
  }

  get configSignature(): string {
    return configSignature(this.opts);
  }

  private authHeaders(): Record<string, string> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.opts.token) headers.Authorization = `Bearer ${this.opts.token}`;
    return headers;
  }

  private buildDialoguePayload(dialogue: LocAvatarDialogue): Record<string, unknown> {
    const payload: Record<string, unknown> = {};
    const endpoint = dialogue.llmEndpoint || this.opts.llmEndpoint || "";
    const model = dialogue.llmModel || this.opts.llmModel || "";
    const apiKey = dialogue.llmApiKey || this.opts.llmApiKey || "";
    if (endpoint && model) {
      payload.endpoint = endpoint;
      payload.model = model;
      if (apiKey) payload.api_key = apiKey;
    }
    if (dialogue.systemPrompt) payload.system_prompt = dialogue.systemPrompt;
    if (typeof dialogue.historyLimit === "number" && dialogue.historyLimit > 0) {
      payload.history_limit = Math.round(dialogue.historyLimit);
    }
    return payload;
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  /** Opens the bridge WS stream. Resolves once the socket is open and the dialogue frame was sent. */
  connect(dialogue: LocAvatarDialogue): Promise<void> {
    if (this.isOpen && !this.connectPromise) return Promise.resolve();
    if (this.connectPromise) return this.connectPromise;

    this.intentionalClose = false;
    this.clearReconnectTimer();

    const language = (dialogue.language || this.opts.language || "zh").trim() || "zh";
    const rate = this.sampleRate;
    const url = toWsUrl(this.bridgeUrl, `/api/avatar-live/stream?rate=${rate}&language=${encodeURIComponent(language)}`);
    this.currentDialogue = { ...dialogue, language };
    this.initSegment = null;
    this.initBuffer = Buffer.alloc(0);
    this.pcmPending = Buffer.alloc(0);

    this.connectPromise = new Promise<void>((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(url, { headers: this.opts.token ? { Authorization: `Bearer ${this.opts.token}` } : undefined });
      this.ws = ws;
      ws.binaryType = "nodebuffer";

      ws.on("open", () => {
        settled = true;
        this.connectPromise = null;
        this.reconnectAttempt = 0;
        const payload = this.buildDialoguePayload(this.currentDialogue);
        try {
          ws.send(JSON.stringify(payload));
        } catch {
          // non-fatal: bridge falls back to default dialogue when parsing fails
        }
        this.emit("log", "info", `已连接 LocAvatar Bridge (${language} · ${rate}Hz)`);
        this.emit("open");
        this.emit("status");
        resolve();
      });

      ws.on("message", (data: WebSocket.RawData, isBinary: boolean) => {
        if (isBinary) {
          const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
          this.handleBinary(buf);
          return;
        }
        const text = Buffer.isBuffer(data) ? data.toString("utf8") : String(data);
        try {
          const evt = JSON.parse(text) as Record<string, unknown>;
          const stage = typeof evt.stage === "string" ? evt.stage : "";
          if (stage) {
            this.emit("stage", { ...evt, stage });
            if (stage === "error") this.emit("log", "error", `LocAvatar: ${String(evt.message || "unknown error")}`);
          }
        } catch {
          // ignore malformed frames
        }
      });

      ws.on("error", (err: Error) => {
        this.emit("log", "error", `LocAvatar Bridge 连接错误: ${err.message}`);
        if (!settled) {
          settled = true;
          this.connectPromise = null;
          reject(err);
        }
      });

      ws.on("close", (code: number, reason: Buffer) => {
        const isCurrent = this.ws === ws;
        if (isCurrent) this.ws = null;
        const detail = reason?.toString("utf8") || "";
        if (!settled) {
          settled = true;
          if (isCurrent) this.connectPromise = null;
          if (code === 409) this.emit("conflict", detail || "GPU 已有活动会话");
          this.emit("log", "warn", `LocAvatar Bridge 连接关闭 (${code}${detail ? `: ${detail}` : ""})`);
          this.emit("status");
          reject(new Error(`LocAvatar bridge closed before open (${code}) ${detail}`.trim()));
          return;
        }
        if (!isCurrent) return; // stale socket replaced by a newer connect/closeSession
        this.connectPromise = null;
        if (code === 409) this.emit("conflict", detail || "GPU 已有活动会话");
        this.emit("log", "warn", `LocAvatar Bridge 连接关闭 (${code}${detail ? `: ${detail}` : ""})`);
        this.emit("status");
        if (!this.intentionalClose) this.scheduleReconnect();
      });
    });
    return this.connectPromise;
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.intentionalClose) return;
    if (this.reconnectAttempt >= MAX_RECONNECT_ATTEMPTS) {
      this.emit("reconnect_failed", "LocAvatar bridge 重连失败（已达上限）");
      this.emit("status");
      return;
    }
    this.reconnectAttempt += 1;
    const attempt = this.reconnectAttempt;
    const delayMs =
      RECONNECT_BACKOFF_MS[Math.min(attempt - 1, RECONNECT_BACKOFF_MS.length - 1)];
    this.emit("reconnecting", { attempt, delayMs });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.intentionalClose || this.isOpen) return;
      this.reconnects += 1;
      this.connect(this.currentDialogue)
        .then(() => {
          this.reconnectAttempt = 0;
          this.emit("reconnected", this.reconnects);
        })
        .catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          this.emit("log", "warn", `LocAvatar Bridge 重连失败 (${attempt}/${MAX_RECONNECT_ATTEMPTS}): ${message}`);
          this.scheduleReconnect();
        });
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private handleBinary(buf: Buffer): void {
    if (buf.length === 0) return;
    if (this.initSegment) {
      this.emit("media", buf);
      return;
    }
    this.initBuffer = this.initBuffer.length ? Buffer.concat([this.initBuffer, buf]) : buf;
    const moofIdx = this.initBuffer.indexOf("moof");
    if (moofIdx < 0) {
      if (this.initBuffer.length > MAX_INIT_BUFFER_BYTES) {
        // Bridge is not sending fragmented MP4; forward everything as media.
        const raw = this.initBuffer;
        this.initBuffer = Buffer.alloc(0);
        this.initSegment = raw;
        this.emit("init", raw);
      }
      return;
    }
    // Walk back 4 bytes to include the box size preceding the `moof` type.
    const initEnd = Math.max(0, moofIdx - 4);
    const init = Buffer.from(this.initBuffer.subarray(0, initEnd));
    const rest = Buffer.from(this.initBuffer.subarray(initEnd));
    this.initBuffer = Buffer.alloc(0);
    this.initSegment = init;
    this.emit("init", init);
    if (rest.length > 0) this.emit("media", rest);
  }

  /** Feed 16kHz mono s16le PCM from the browser; reframes into 20ms bridge frames. */
  sendPcm16(pcm: Uint8Array): boolean {
    if (!this.isOpen || !this.ws) return false;
    this.pcmPending = this.pcmPending.length > 0 ? Buffer.concat([this.pcmPending, Buffer.from(pcm)]) : Buffer.from(pcm);
    const maxPending = this.frameBytes * 100; // 2s cap
    if (this.pcmPending.length > maxPending) {
      this.pcmPending = Buffer.from(this.pcmPending.subarray(this.pcmPending.length - maxPending));
    }
    while (this.pcmPending.length >= this.frameBytes && this.ws && this.ws.readyState === WebSocket.OPEN) {
      const frame = this.pcmPending.subarray(0, this.frameBytes);
      this.pcmPending = this.pcmPending.subarray(this.frameBytes);
      this.ws.send(frame);
    }
    return true;
  }

  private sendTextFrame(payload: Record<string, unknown>): boolean {
    if (!this.isOpen || !this.ws) return false;
    try {
      this.ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  /** Patch 0001: text-driven turn (`say`) skipping VAD/ASR/LLM. */
  say(text: string, interrupt = false): boolean {
    const trimmed = text.trim();
    if (!trimmed) return false;
    return this.sendTextFrame({ type: "say", text: trimmed, interrupt: Boolean(interrupt) });
  }

  cancel(): boolean {
    return this.sendTextFrame({ type: "cancel" });
  }

  async postJson(pathname: string, body: Record<string, unknown>, timeoutMs = 5000): Promise<Record<string, unknown>> {
    const res = await fetch(`${this.bridgeUrl}${pathname}`, {
      method: "POST",
      headers: this.authHeaders(),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      json = { raw: text };
    }
    if (!res.ok) {
      throw new Error(`bridge ${pathname} -> ${res.status} ${text.slice(0, 200)}`);
    }
    return json;
  }

  async getJson(pathname: string, timeoutMs = 4000): Promise<Record<string, unknown>> {
    const res = await fetch(`${this.bridgeUrl}${pathname}`, {
      method: "GET",
      headers: this.opts.token ? { Authorization: `Bearer ${this.opts.token}` } : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`bridge ${pathname} -> ${res.status}`);
    return (await res.json()) as Record<string, unknown>;
  }

  async sayHttp(text: string, interrupt = false): Promise<Record<string, unknown>> {
    return this.postJson("/api/avatar-live/say", { text, interrupt: Boolean(interrupt) });
  }

  /** Patch 0003: hard session release (used when the last browser subscriber leaves or on stop). */
  async closeSession(): Promise<void> {
    this.intentionalClose = true;
    this.clearReconnectTimer();
    this.reconnectAttempt = 0;
    const wasOpen = this.isOpen;
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      try {
        ws.close(1000, "gateway_session_close");
      } catch {
        // ignore
      }
    }
    this.pcmPending = Buffer.alloc(0);
    this.initBuffer = Buffer.alloc(0);
    try {
      await this.postJson("/api/avatar-live/session/close", {}, 2500);
    } catch {
      // upstream without patch 0003 still releases the session when the WS closes
    }
    if (wasOpen || this.initSegment) {
      this.initSegment = null;
      this.emit("log", "info", "LocAvatar GPU 会话已释放");
      this.emit("status");
    }
  }

  /** Patch 0004: RTMP tee on the GPU host. */
  async setRtmp(on: boolean, url = ""): Promise<Record<string, unknown>> {
    return this.postJson("/api/avatar-live/rtmp", { on: Boolean(on), url }, 8000);
  }

  async refreshBridgeStatus(): Promise<Record<string, unknown>> {
    return this.getJson("/api/avatar-live/status");
  }
}

export interface LocAvatarSubscriber {
  id: number;
  sendMedia: (meta: LocAvatarMediaMeta, payload: Uint8Array) => void;
}

interface HubSubscriber extends LocAvatarSubscriber {
  paused: boolean;
}

export interface LocAvatarHubOptions extends LocAvatarClientOptions {
  subscriberGraceMs?: number;
  /** Optional injected client (tests / custom transports). */
  client?: LocAvatarClient;
  /** Estimated GPU rental price per hour (CNY); 0 disables cost reporting. */
  hourlyCostCny?: number;
  /** Emit a cost guardrail warning every N minutes a session stays open (default 60). */
  costWarnMinutes?: number;
}

export interface LocAvatarSessionClosedEvent {
  reason: string;
  durationMs: number;
  costCny: number;
  hourlyCostCny: number;
}

/**
 * Singleton GPU-session owner for the gateway: one bridge session, N browser subscribers.
 * Media frames fan out to every subscriber; when the last subscriber leaves, the GPU
 * session is released after a short grace period so refreshes do not trigger 409.
 *
 * Session ownership: the first `session.start` WS claims the owner lease (`ownerId`);
 * only the owner may restart/close/say/cancel. Viewers may subscribe without restarting.
 */
export class LocAvatarHub extends EventEmitter {
  readonly client: LocAvatarClient;
  private readonly subscriberGraceMs: number;
  private readonly subs = new Map<number, HubSubscriber>();
  private nextSubId = 1;
  private initSegment: Uint8Array | null = null;
  private mediaSeq = 0;
  private epoch = 0;
  private ownerId: string | null = null;
  private reconnects = 0;
  private queueDepth: number | undefined;
  private closeTimer: NodeJS.Timeout | null = null;
  private queueRefreshTimer: NodeJS.Timeout | null = null;
  private queueRefreshInFlight = false;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private dialogue: LocAvatarDialogue = {};
  private currentStage = "idle";
  private lastError = "";
  private phase: LocAvatarSessionStatus["phase"] = "idle";
  private rtmpActive = false;
  private rtmpDropped: number | undefined;
  private rtmpRestarts: number | undefined;
  private sayDropped: number | undefined;
  private startChain: Promise<void> = Promise.resolve();
  private disposed = false;
  private initAt = 0;
  private firstMediaReported = false;
  private readonly hourlyCostCny: number;
  private readonly costWarnMs: number;
  private sessionOpenedAt = 0;
  private nextCostWarnAt = 0;
  private sessionCloses = 0;
  private lastSessionMs = 0;
  private sessionSecondsTotal = 0;
  private sessionCostCnyTotal = 0;
  private gpuMemoryUsedMb: number | undefined;
  private gpuMemoryTotalMb: number | undefined;
  private gpuFps: number | undefined;
  
  constructor(opts: LocAvatarHubOptions) {
    super();
    this.client = opts.client ?? new LocAvatarClient(opts);
    this.subscriberGraceMs = Math.max(0, opts.subscriberGraceMs ?? 8000);
    this.hourlyCostCny = Number.isFinite(opts.hourlyCostCny) ? Math.max(0, opts.hourlyCostCny ?? 0) : 0;
    const warnMinutes = Number.isFinite(opts.costWarnMinutes) ? (opts.costWarnMinutes as number) : 60;
    this.costWarnMs = Math.max(5, warnMinutes) * 60_000;
  
    this.client.on("open", () => {
      this.epoch += 1;
      if (!this.sessionOpenedAt) {
        this.sessionOpenedAt = Date.now();
        this.nextCostWarnAt = this.sessionOpenedAt + this.costWarnMs;
      }
      if (this.phase !== "ready") {
        this.phase = "connecting";
        this.emit("status");
      }
    });

    this.client.on("init", (segment: Buffer) => {
      this.initSegment = new Uint8Array(segment);
      this.initAt = Date.now();
      this.firstMediaReported = false;
      this.phase = "ready";
      this.lastError = "";
      const meta = this.nextMeta({ isInit: true });
      for (const sub of this.subs.values()) {
        if (!sub.paused) sub.sendMedia(meta, this.initSegment);
      }
      this.emit("status");
    });

    this.client.on("media", (chunk: Buffer) => {
      if (this.phase !== "ready") {
        this.phase = "ready";
        this.emit("status");
      }
      if (!this.firstMediaReported && this.initAt > 0) {
        this.firstMediaReported = true;
        this.emit("first_media", Date.now() - this.initAt);
      }
      const meta = this.nextMeta({});
      const payload = new Uint8Array(chunk);
      for (const sub of this.subs.values()) {
        if (!sub.paused) sub.sendMedia(meta, payload);
      }
    });

    this.client.on("stage", (evt: Record<string, unknown>) => {
      const stage = String(evt.stage || "");
      if (stage) this.currentStage = stage;
      if (stage === "error") {
        this.lastError = String(evt.message || "bridge error");
        this.phase = "error";
        this.emit("status");
      }
      this.emit("stage", evt);
    });

    this.client.on("reconnecting", (info: { attempt: number; delayMs: number }) => {
      this.phase = "reconnecting";
      this.lastError = `bridge 断开，${info.delayMs}ms 后重连 (${info.attempt}/${MAX_RECONNECT_ATTEMPTS})`;
      this.emit("log", "warn", this.lastError);
      this.emit("status");
    });

    this.client.on("reconnected", (count: number) => {
      this.reconnects = count;
      this.phase = "connecting";
      this.lastError = "";
      this.emit("log", "info", `LocAvatar Bridge 已重连 (第 ${count} 次)`);
      this.emit("reconnected", count);
      this.emit("status");
    });

    this.client.on("reconnect_failed", (message: string) => {
      this.phase = "error";
      this.lastError = message;
      this.emit("status");
    });

    this.client.on("status", () => this.emit("status"));
    this.client.on("log", (level: string, message: string) => this.emit("log", level, message));
    this.client.on("conflict", () => {
      this.lastError = "GPU 会话被占用 (409)";
      this.phase = "error";
      this.emit("conflict");
      this.emit("status");
    });

    this.heartbeatTimer = setInterval(() => {
      void this.refreshQueueDepth();
      this.checkSessionCost();
    }, BRIDGE_STATUS_HEARTBEAT_MS);
    this.heartbeatTimer.unref?.();
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      void this.refreshQueueDepth();
      this.checkSessionCost();
    }, BRIDGE_STATUS_HEARTBEAT_MS);
    this.heartbeatTimer.unref?.();
  }

  /** Records the end of a GPU session for cost accounting and emits `session_closed`. */
  private finalizeSession(reason: string): void {
    if (!this.sessionOpenedAt) return;
    const durationMs = Math.max(0, Date.now() - this.sessionOpenedAt);
    const costCny = (durationMs / 3_600_000) * this.hourlyCostCny;
    this.sessionOpenedAt = 0;
    this.nextCostWarnAt = 0;
    this.sessionCloses += 1;
    this.lastSessionMs = durationMs;
    this.sessionSecondsTotal += durationMs / 1000;
    this.sessionCostCnyTotal += costCny;
    const evt: LocAvatarSessionClosedEvent = {
      reason,
      durationMs,
      costCny,
      hourlyCostCny: this.hourlyCostCny,
    };
    if (this.hourlyCostCny > 0) {
      this.emit(
        "log",
        "info",
        `GPU 会话结束 (${reason})，时长 ${(durationMs / 60_000).toFixed(1)} 分钟，估算成本 ¥${costCny.toFixed(2)}`
      );
    } else {
      this.emit("log", "info", `GPU 会话结束 (${reason})，时长 ${(durationMs / 60_000).toFixed(1)} 分钟`);
    }
    this.emit("session_closed", evt);
  }

  /** Cost guardrail: warns (and tallies) when a session stays open past the hourly threshold. */
  private checkSessionCost(): void {
    if (!this.sessionOpenedAt || this.costWarnMs <= 0) return;
    const now = Date.now();
    if (now < this.nextCostWarnAt) return;
    const durationMs = now - this.sessionOpenedAt;
    const minutes = durationMs / 60_000;
    const costCny = (durationMs / 3_600_000) * this.hourlyCostCny;
    this.emit(
      "log",
      "warn",
      `GPU 会话已持续 ${minutes.toFixed(0)} 分钟（订阅者 ${this.subs.size}）` +
        (this.hourlyCostCny > 0 ? `，估算成本 ¥${costCny.toFixed(2)}` : "")
    );
    while (this.nextCostWarnAt <= now) this.nextCostWarnAt += this.costWarnMs;
  }

  private nextMeta(extra: Partial<LocAvatarMediaMeta>): LocAvatarMediaMeta {
    this.mediaSeq += 1;
    return {
      seq: this.mediaSeq,
      ts: Date.now(),
      stage: this.currentStage,
      mime: MEDIA_MIME,
      epoch: this.epoch,
      ...extra,
    };
  }

  get subscriberCount(): number {
    return this.subs.size;
  }

  hasSubscribers(): boolean {
    return this.subs.size > 0;
  }

  get isSessionOpen(): boolean {
    return this.client.isOpen;
  }

  get owner(): string | null {
    return this.ownerId;
  }

  get currentEpoch(): number {
    return this.epoch;
  }

  /** Claims the single active session lease for the given WS id. Idempotent for the current owner. */
  claimOwner(wsId: string): boolean {
    if (!this.ownerId || this.ownerId === wsId) {
      if (this.ownerId !== wsId) {
        this.ownerId = wsId;
        this.emit("status");
      }
      return true;
    }
    return false;
  }

  releaseOwner(wsId: string): boolean {
    if (this.ownerId !== wsId) return false;
    this.ownerId = null;
    this.emit("status");
    return true;
  }

  isOwner(wsId: string | null | undefined): boolean {
    return Boolean(wsId) && this.ownerId === wsId;
  }

  getStatus(): LocAvatarSessionStatus {
    const now = Date.now();
    const sessionDurationMs = this.sessionOpenedAt ? Math.max(0, now - this.sessionOpenedAt) : undefined;
    const currentCostCny = sessionDurationMs !== undefined ? (sessionDurationMs / 3_600_000) * this.hourlyCostCny : 0;
    return {
      phase: this.phase,
      connected: this.client.isOpen,
      bridgeUrl: this.client.bridgeUrl,
      sessionActive: this.client.isOpen,
      engine: this.dialogue.engine,
      language: this.dialogue.language,
      subscribers: this.subs.size,
      queueDepth: this.queueDepth,
      rtmpActive: this.rtmpActive,
      lastError: this.lastError || undefined,
      epoch: this.epoch,
      ownerId: this.ownerId,
      reconnects: this.reconnects,
      sayDropped: this.sayDropped,
      rtmpDropped: this.rtmpDropped,
      rtmpRestarts: this.rtmpRestarts,
      sessionDurationMs,
      sessionCostCny: sessionDurationMs !== undefined ? currentCostCny : undefined,
      sessionCostCnyTotal: this.sessionCostCnyTotal + currentCostCny,
      gpuMemoryUsedMb: this.gpuMemoryUsedMb,
      gpuMemoryTotalMb: this.gpuMemoryTotalMb,
      gpuFps: this.gpuFps,
    };
  }

  /** Aggregated GPU-session cost stats (used by `/api/metrics` and Admin). */
  getSessionStats(): {
    sessionOpen: boolean;
    currentDurationMs: number;
    lastSessionMs: number;
    sessionCloses: number;
    sessionSecondsTotal: number;
    sessionCostCnyTotal: number;
    hourlyCostCny: number;
  } {
    const now = Date.now();
    const currentDurationMs = this.sessionOpenedAt ? Math.max(0, now - this.sessionOpenedAt) : 0;
    return {
      sessionOpen: Boolean(this.sessionOpenedAt),
      currentDurationMs,
      lastSessionMs: this.lastSessionMs,
      sessionCloses: this.sessionCloses,
      sessionSecondsTotal: this.sessionSecondsTotal + currentDurationMs / 1000,
      sessionCostCnyTotal: this.sessionCostCnyTotal + (currentDurationMs / 3_600_000) * this.hourlyCostCny,
      hourlyCostCny: this.hourlyCostCny,
    };
  }

  private cancelCloseTimer(): void {
    if (this.closeTimer) {
      clearTimeout(this.closeTimer);
      this.closeTimer = null;
    }
  }

  private scheduleQueueRefresh(): void {
    if (this.disposed) return;
    if (this.queueRefreshTimer) clearTimeout(this.queueRefreshTimer);
    this.queueRefreshTimer = setTimeout(() => {
      this.queueRefreshTimer = null;
      void this.refreshQueueDepth();
    }, QUEUE_REFRESH_DEBOUNCE_MS);
    this.queueRefreshTimer.unref?.();
  }

  async refreshQueueDepth(): Promise<void> {
    if (this.disposed || this.queueRefreshInFlight) return;
    if (!this.client.isOpen) {
      if (this.queueDepth !== undefined) {
        this.queueDepth = undefined;
        this.emit("status");
      }
      return;
    }
    this.queueRefreshInFlight = true;
    try {
      const status = await this.client.refreshBridgeStatus();
      const raw = status.queue_depth ?? status.queueDepth;
      const depth = typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
      if (depth !== this.queueDepth) {
        this.queueDepth = depth;
        this.emit("status");
      }
      const rtmp = status.rtmp_active;
      if (typeof rtmp === "boolean" && rtmp !== this.rtmpActive) {
        this.rtmpActive = rtmp;
        this.emit("status");
      }
      const sayDropped = typeof status.say_dropped === "number" ? status.say_dropped : undefined;
      if (sayDropped !== undefined && sayDropped !== this.sayDropped) {
        this.sayDropped = sayDropped;
        this.emit("status");
      }
      const rtmpDropped = typeof status.rtmp_dropped === "number" ? status.rtmp_dropped : undefined;
      if (rtmpDropped !== undefined && rtmpDropped !== this.rtmpDropped) {
        this.rtmpDropped = rtmpDropped;
        this.emit("status");
      }
      const rtmpRestarts = typeof status.rtmp_restarts === "number" ? status.rtmp_restarts : undefined;
      if (rtmpRestarts !== undefined && rtmpRestarts !== this.rtmpRestarts) {
        this.rtmpRestarts = rtmpRestarts;
        this.emit("status");
      }
      // Optional GPU telemetry from the bridge (patch 0006+ / nvidia-smi sidecar): pass through when present.
      const gpuUsed = typeof status.gpu_memory_used_mb === "number" ? status.gpu_memory_used_mb : undefined;
      const gpuTotal = typeof status.gpu_memory_total_mb === "number" ? status.gpu_memory_total_mb : undefined;
      const gpuFps = typeof status.gpu_fps === "number" ? status.gpu_fps : typeof status.fps === "number" ? status.fps : undefined;
      const gpuChanged = gpuUsed !== this.gpuMemoryUsedMb || gpuTotal !== this.gpuMemoryTotalMb || gpuFps !== this.gpuFps;
      if (gpuChanged) {
        this.gpuMemoryUsedMb = gpuUsed;
        this.gpuMemoryTotalMb = gpuTotal;
        this.gpuFps = gpuFps;
        this.emit("status");
      }
    } catch {
      // bridge without patch 0005 / status unavailable: keep undefined queueDepth
    } finally {
      this.queueRefreshInFlight = false;
    }
  }

  private scheduleClose(reason: string): void {
    this.cancelCloseTimer();
    if (!this.client.isOpen) return;
    const grace = this.subscriberGraceMs;
    const run = () => {
      this.closeTimer = null;
      if (this.subs.size > 0) return;
      void this.client
        .closeSession()
        .catch(() => {})
        .then(() => {
          this.initSegment = null;
          this.phase = "idle";
          this.ownerId = null;
          this.queueDepth = undefined;
          this.finalizeSession(reason);
          this.emit("log", "info", `最后订阅者已退出，GPU 会话已关闭 (${reason})`);
          this.emit("status");
        });
    };
    if (grace <= 0) {
      run();
      return;
    }
    this.closeTimer = setTimeout(run, grace);
    this.closeTimer.unref?.();
  }

  /** Starts (or restarts) the single GPU session with the given dialogue/persona config. */
  async startSession(dialogue: LocAvatarDialogue): Promise<void> {
    const run = async (): Promise<void> => {
      if (this.disposed) {
        this.disposed = false;
        this.startHeartbeat();
      }
      this.cancelCloseTimer();
      const changed = !dialogueEqual(dialogue, this.dialogue);
      this.dialogue = { ...dialogue };
      if (this.client.isOpen && !changed) {
        if (this.phase !== "ready") {
          this.phase = "connecting";
          this.emit("status");
        }
        return;
      }
      if (this.client.isOpen && changed) {
        await this.client.closeSession();
        this.initSegment = null;
        this.finalizeSession("restart_config");
      }
      this.phase = "connecting";
      this.lastError = "";
      this.emit("status");
      try {
        await this.client.connect(this.dialogue);
        if (!this.client.isOpen) {
          this.phase = "error";
          this.lastError = this.lastError || "bridge disconnected";
          this.emit("status");
        }
      } catch (err) {
        this.phase = "error";
        this.lastError = err instanceof Error ? err.message : String(err);
        this.emit("status");
        throw err;
      }
    };
    // Serialize concurrent startSession calls (single-flight); later callers re-check changed state.
    const next = this.startChain.catch(() => {}).then(run);
    this.startChain = next;
    try {
      await next;
    } finally {
      if (this.startChain === next) this.startChain = Promise.resolve();
    }
  }

  /** Registers a browser subscriber; replays the cached init segment when present. */
  subscribe(sendMedia: LocAvatarSubscriber["sendMedia"]): number {
    this.cancelCloseTimer();
    const id = this.nextSubId++;
    this.subs.set(id, { id, sendMedia, paused: false });
    if (this.initSegment) {
      sendMedia(this.nextMeta({ isInit: true }), this.initSegment);
    }
    this.emit("status");
    return id;
  }

  unsubscribe(id: number, reason = "session_stop"): void {
    if (!this.subs.delete(id)) return;
    this.emit("status");
    if (this.subs.size === 0) this.scheduleClose(reason);
  }

  /** Pauses/resumes media fan-out to one subscriber (e.g. while it switches to LiveKit). */
  setSubscriberPaused(id: number, paused: boolean): void {
    const sub = this.subs.get(id);
    if (!sub || sub.paused === paused) return;
    sub.paused = paused;
    this.emit("status");
  }

  hasSubscriber(id: number): boolean {
    return this.subs.has(id);
  }

  sendPcm16(pcm: Uint8Array): boolean {
    return this.client.sendPcm16(pcm);
  }

  say(text: string, interrupt = false): boolean {
    if (!this.client.isOpen) return false;
    const ok = this.client.say(text, interrupt);
    if (ok) this.scheduleQueueRefresh();
    return ok;
  }

  cancel(): boolean {
    const ok = this.client.cancel();
    if (ok) this.scheduleQueueRefresh();
    return ok;
  }

  async setRtmp(on: boolean, url = ""): Promise<Record<string, unknown>> {
    const res = await this.client.setRtmp(on, url);
    this.rtmpActive = Boolean(on);
    this.emit("status");
    return res;
  }

  async shutdown(): Promise<void> {
    this.disposed = true;
    this.cancelCloseTimer();
    if (this.queueRefreshTimer) {
      clearTimeout(this.queueRefreshTimer);
      this.queueRefreshTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.subs.clear();
    this.ownerId = null;
    this.queueDepth = undefined;
    this.rtmpActive = false;
    await this.client.closeSession().catch(() => {});
    this.finalizeSession("shutdown");
    this.initSegment = null;
    this.phase = "idle";
    this.emit("closed");
    this.emit("status");
  }
}
