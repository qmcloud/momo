import { EventEmitter } from "node:events";
import WebSocket from "ws";
import { HttpsProxyAgent } from "https-proxy-agent";
import type { PersonaConfig, UsageSummary, VideoSource, WakePolicyType } from "@momo/protocol";

const SUPPORTED_REPLY_LANGUAGES = new Set([
  "auto",
  "zh",
  "en",
  "ja",
  "ko",
  "de",
  "fr",
  "es",
  "ru",
  "it",
  "pt",
  "tr",
  "el",
  "id",
  "ms",
]);

function normalizeReplyLanguage(lang?: string): string | undefined {
  if (!lang) return undefined;
  const lower = lang.trim().toLowerCase();
  if (!lower || lower === "auto") return "auto";
  const primary = lower.split(/[-_]/)[0];
  return SUPPORTED_REPLY_LANGUAGES.has(primary) ? primary : undefined;
}

export interface MossVideoConfig {
  codec: string;
  fps: number;
  bitrate_kbps: number;
  keyframe_interval_ms: number;
  max_long_side: number;
}

export interface MossAudioChunkEvent {
  runId: string;
  turnId: string;
  chunkId: string;
  sampleRate: number;
  durationMs: number;
  recvTs: number;
  pcm: Uint8Array;
}

export interface MossProtocolTrace {
  ts: number;
  dir: "in" | "out";
  action: string;
  runId?: string;
  turnId?: string;
  turn?: string;
  reason?: string;
  status?: string | null;
  outcome?: string;
  kind?: string;
  keyFrame?: boolean;
  sceneVersion?: number;
  frameHash?: string;
  samples16k: number;
  videoFramesSent: number;
}

export class MossLiveClient extends EventEmitter {
  private ws: WebSocket | null = null;
  private apiKey: string;
  private wsBaseUrl: string;
  private config: PersonaConfig;
  private enableVideo: boolean;
  private sessionId: string | null = null;
  private outputSampleRate = 16000;
  private videoConfig: MossVideoConfig | null = null;
  private taggedMode = false;
  private mediaNegotiated = false;
  private standbyPaused = false;
  private standbyVideoPaused = false;
  private userSpeechActive = false;
  private closingGracefully = false;
  private sentAudioSamples16k = 0n;
  private videoFramesSent = 0;
  private lastSpeechKeyframeTs = 0;
  private latestVideoSceneMeta: { sceneVersion: number; frameHash: string; source: VideoSource; ts: number } | null = null;
  private lastAppliedLeadMs: number = 0;
  private lastAppliedSpeed: number = 1.0;
  private lastAppliedVolDb: number = 0;
  private closeResolve: (() => void) | null = null;
  private pendingAudioCtx: {
    runId: string;
    turnId: string;
    chunkId: string;
    durationMs?: number;
  } | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private eventSeq = 0;

  constructor(opts: {
    apiKey: string;
    wsBaseUrl: string;
    config: PersonaConfig;
    enableVideo?: boolean;
  }) {
    super();
    this.apiKey = opts.apiKey;
    this.wsBaseUrl = opts.wsBaseUrl;
    this.config = opts.config;
    this.enableVideo = Boolean(opts.enableVideo);
  }

  get currentOutputSampleRate(): number {
    return this.outputSampleRate;
  }

  get currentVideoConfig(): MossVideoConfig | null {
    return this.videoConfig;
  }

  get isOpen(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  connect(): void {
    const sep = this.wsBaseUrl.includes("?") ? "&" : "?";
    const url = `${this.wsBaseUrl}${sep}model=${encodeURIComponent(this.config.model)}`;
    this.emit("log", "info", `Connecting to MOSS-Live: ${url}`);
    this.emit("status", { state: "connecting" });

    const isLoopback = /^wss?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/i.test(url);
    const proxyUrl = !isLoopback ? process.env.HTTPS_PROXY || process.env.https_proxy : undefined;
    const agent = proxyUrl ? new HttpsProxyAgent(proxyUrl) : undefined;

    this.ws = new WebSocket(url, {
      agent,
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
      },
    });

    this.ws.on("open", () => {
      this.sentAudioSamples16k = 0n;
      this.videoFramesSent = 0;
      this.emit("log", "info", "MOSS-Live WS open, sending attach_session");
      this.sendJson({
        action: "attach_session",
        session_id: null,
        memory_scope: "session",
      });
      this.pingTimer = setInterval(() => {
        if (this.isOpen) {
          this.sendJson({ action: "ping", timestamp: Date.now() });
        }
      }, 15000);
    });

    this.ws.on("message", (raw: WebSocket.RawData, isBinary: boolean) => {
      if (isBinary) {
        const buf = Buffer.isBuffer(raw)
          ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
          : new Uint8Array(raw as ArrayBuffer);
        this.handleBinaryAudio(buf);
        return;
      }
      try {
        const msg = JSON.parse(raw.toString("utf8")) as { action?: string; data?: Record<string, any> };
        this.handleJsonEvent(msg);
      } catch (err) {
        this.emit("log", "error", `Failed to parse MOSS JSON: ${String(err)}`);
      }
    });

    this.ws.on("unexpected-response", (_req, res) => {
      let body = "";
      res.on("data", (chunk) => {
        body += chunk.toString("utf8");
      });
      res.on("end", () => {
        const msg = `MOSS WS HTTP ${res.statusCode}: ${body.trim() || res.statusMessage || "rejected"}`;
        this.emit("log", "error", msg);
        this.emit("status", { state: "error", message: msg });
      });
    });

    this.ws.on("error", (err) => {
      this.emit("log", "error", `MOSS WS error: ${err.message}`);
      this.emit("status", { state: "error", message: err.message });
    });

    this.ws.on("close", (code, reasonBuf) => {
      if (this.pingTimer) {
        clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      const reason = reasonBuf.toString("utf8");
      this.emit("log", "info", `MOSS WS closed (code=${code}, reason=${reason || "none"})`);
      this.ws = null;
      this.taggedMode = false;
      this.mediaNegotiated = false;
      this.standbyPaused = false;
      this.standbyVideoPaused = false;
      this.userSpeechActive = false;
      if (this.closeResolve) {
        this.closeResolve();
        this.closeResolve = null;
      }
      if (!this.closingGracefully) {
        this.emit("status", { state: "idle", message: reason || `Closed (${code})` });
      }
    });
  }

  private emitTrace(dir: "in" | "out", action: string, extra?: Partial<MossProtocolTrace>): void {
    const trace: MossProtocolTrace = {
      ts: Date.now(),
      dir,
      action,
      samples16k: Number(this.sentAudioSamples16k),
      videoFramesSent: this.videoFramesSent,
      ...(this.latestVideoSceneMeta
        ? {
            sceneVersion: this.latestVideoSceneMeta.sceneVersion,
            frameHash: this.latestVideoSceneMeta.frameHash,
          }
        : {}),
      ...extra,
    };
    this.emit("trace", trace);
  }

  updateVideoSceneMeta(meta: { sceneVersion: number; frameHash: string; source: VideoSource; ts: number }): void {
    this.latestVideoSceneMeta = meta;
  }

  get currentVideoSceneMeta() {
    return this.latestVideoSceneMeta;
  }

  private handleJsonEvent(msg: { action?: string; data?: Record<string, any> }): void {
    const action = msg.action ?? "";
    const data = msg.data ?? {};
    if (action && action !== "pong" && action !== "response.audio.context" && action !== "output.transcript.updated" && action !== "input.transcript.updated") {
      this.emitTrace("in", action, {
        runId: data.run_id ? String(data.run_id) : undefined,
        turnId: data.turn_id ? String(data.turn_id) : undefined,
        turn: data.turn ? String(data.turn) : undefined,
        reason: typeof data.reason === "string" ? data.reason : undefined,
        status: typeof data.status === "string" ? data.status : undefined,
        outcome: data.outcome ? String(data.outcome) : undefined,
        kind: data.kind ? String(data.kind) : undefined,
      });
    }

    switch (action) {
      case "session_attached": {
        this.sessionId = String(data.session_id ?? "");
        this.emit("log", "info", `Session attached: ${this.sessionId}`);
        if (this.config.voiceName) {
          this.sendJson({
            action: "change_voice",
            voice_name: this.config.voiceName,
          });
        } else {
          this.sendSessionUpdate();
        }
        break;
      }

      case "voice_changed": {
        this.emit("log", "info", `Voice active: ${data.name ?? this.config.voiceName}`);
        this.sendSessionUpdate();
        break;
      }

      case "session.updated": {
        if (data.error) {
          this.emit("log", "error", `session.update failed: ${data.error}`);
          this.emit("status", { state: "error", message: String(data.error) });
          return;
        }
        if (this.mediaNegotiated) {
          const langNote = data.reply_language ? ` (lang=${data.reply_language})` : "";
          this.emit("log", "info", `MOSS-Live 1.1 会话策略已热更新${langNote}`);
          return;
        }
        this.mediaNegotiated = true;
        this.emit("log", "info", "Persona & 1.1 scenario configured, negotiating tagged-v1 & media");
        this.sendJson({ action: "media.mode", binary_protocol: "tagged-v1" });
        this.taggedMode = true;

        const videoIntervalMs = Math.min(
          5000,
          Math.max(200, Math.round(this.config.videoIntervalMs ?? 500))
        );
        const mediaPayload: Record<string, any> = {
          action: "media.configure",
          output_audio: {
            format: "pcm16",
            sample_rate: 16000,
          },
          playback: this.config.playbackMode === "server" ? "server" : "client",
        };
        if (this.enableVideo) {
          mediaPayload.video = {
            stream: {
              codecs: ["vp8"],
              fps: 10,
              bitrate_kbps: 800,
              max_long_side: 960,
            },
            interval_ms: videoIntervalMs,
          };
        }
        this.sendJson(mediaPayload);
        break;
      }

      case "media.configured": {
        if (data.error) {
          this.emit("log", "warn", `media.configure error: ${data.error}`);
        }
        const outAudio = data.output_audio as { sample_rate?: number } | undefined;
        if (outAudio?.sample_rate) {
          this.outputSampleRate = Number(outAudio.sample_rate);
        } else {
          this.outputSampleRate = 48000;
        }
        const vStream = data.video?.stream as MossVideoConfig | undefined;
        this.videoConfig = vStream?.codec ? vStream : null;

        this.sendJson({
          action: "client_context.update",
          context: { time_zone: "Asia/Shanghai" },
        });
        this.sendJson({ action: "mic_state", enabled: true });

        // MOSS-Live 1.1 native output buffering / volume / speed tuning
        this.applyInitialMediaOutput();

        this.emit(
          "log",
          "info",
          `MOSS-Live ready (model=${this.config.model}, outSR=${this.outputSampleRate}Hz, playback=${data.playback ?? "client"}, video=${this.videoConfig?.codec ?? "off"})`
        );
        this.emit("status", {
          state: "ready",
          sessionId: this.sessionId ?? undefined,
          outputSampleRate: this.outputSampleRate,
          videoConfig: this.videoConfig,
        });
        break;
      }

      case "media.output.configured": {
        const volumeDb = typeof data.volume_db === "number" ? data.volume_db : 0;
        const speed = typeof data.speed === "number" ? data.speed : 1.0;
        const deliveryLeadMs = typeof data.delivery_lead_ms === "number" ? data.delivery_lead_ms : 0;
        this.emit("media.output", { volumeDb, speed, deliveryLeadMs });
        this.emit(
          "log",
          "info",
          `MOSS 1.1 输出参数生效: lead=${deliveryLeadMs}ms, speed=${speed.toFixed(2)}x, vol=${volumeDb}dB`
        );
        break;
      }

      case "session.paused": {
        this.standbyPaused = true;
        const wakeType = (data.wake_policy?.type ?? "speech") as WakePolicyType;
        this.standbyVideoPaused = wakeType === "speech";
        const reason = String(data.reason ?? "idle_timeout");
        const idleTimeoutS = typeof data.idle_timeout_s === "number" ? data.idle_timeout_s : undefined;
        this.emit("standby", {
          paused: true,
          reason,
          idleTimeoutS,
          wakePolicy: wakeType,
        });
        this.emit(
          "log",
          "info",
          `💤 进入 1.1 待机模式 (reason=${reason}, wake=${wakeType}${this.standbyVideoPaused ? ", 暂停视频上行" : ""})`
        );
        break;
      }

      case "session.resumed": {
        this.standbyPaused = false;
        this.standbyVideoPaused = false;
        const reason = String(data.reason ?? "speech");
        const pausedMs = typeof data.paused_ms === "number" ? data.paused_ms : 0;
        this.emit("standby", {
          paused: false,
          reason,
          pausedMs,
        });
        this.emit(
          "log",
          "info",
          `☀ 已从待机唤醒 (reason=${reason}, 待机 ${(pausedMs / 1000).toFixed(1)}s)`
        );
        break;
      }

      case "conversation.item.created": {
        this.emit("conversation.item.created", {
          itemId: data.item?.id ?? data.item_id ?? undefined,
          role: data.item?.role ?? undefined,
        });
        break;
      }

      case "input.completed": {
        const outcome = data.outcome === "no_response" ? "no_response" : "response";
        const turn = data.turn ? String(data.turn) : undefined;
        const runId = data.run_id ? String(data.run_id) : undefined;
        const itemId = data.item_id ? String(data.item_id) : undefined;
        this.emit("input.completed", { turn, outcome, runId, itemId });
        if (outcome === "no_response") {
          this.emit("log", "info", `MOSS 1.1 判定不接话 (input.completed: no_response)`);
        }
        break;
      }

      case "response.created": {
        const runId = String(data.run_id ?? "");
        const turnId = String(data.turn_id ?? "");
        const kind = data.kind === "backchannel" ? "backchannel" : "speech";
        const clientEventId = data.client_event_id ? String(data.client_event_id) : undefined;
        this.emit("response.created", { runId, turnId, kind, clientEventId });
        if (kind === "backchannel") {
          this.emit("log", "info", `MOSS 1.1 附和回应 (backchannel) [run=${runId.slice(0, 8)}]`);
        }
        break;
      }

      case "response.cancelled": {
        const clientEventId = data.client_event_id ? String(data.client_event_id) : undefined;
        this.emit("response.cancelled", { clientEventId });
        this.emit("log", "warn", `MOSS 1.1 已撤回排队回复${clientEventId ? ` (event=${clientEventId})` : ""}`);
        break;
      }

      case "input.speech.started":
        this.userSpeechActive = true;
        this.emit("speech", true);
        break;
      case "input.speech.stopped":
        this.userSpeechActive = false;
        this.emit("speech", false);
        break;

      case "input.transcript.updated":
        this.emit("transcript.input", { text: String(data.text ?? ""), done: false });
        break;
      case "input.transcript.done":
        this.emit("transcript.input", {
          text: String(data.text ?? ""),
          done: true,
          turn: data.turn ? String(data.turn) : undefined,
        });
        break;
      case "input.transcript.revised":
        this.emit("transcript.input", {
          text: String(data.text ?? ""),
          done: true,
          turn: data.turn ? String(data.turn) : undefined,
          revised: true,
        });
        break;

      case "output.transcript.updated":
        this.emit("transcript.output", {
          text: String(data.text ?? ""),
          done: false,
          runId: data.run_id ? String(data.run_id) : undefined,
          turnId: data.turn_id ? String(data.turn_id) : undefined,
        });
        break;
      case "output.transcript.done":
        this.emit("transcript.output", {
          text: String(data.text ?? ""),
          done: true,
          runId: data.run_id ? String(data.run_id) : undefined,
          turnId: data.turn_id ? String(data.turn_id) : undefined,
        });
        break;

      case "response.audio.started":
        this.emit("response.started", {
          runId: String(data.run_id ?? ""),
          turnId: String(data.turn_id ?? ""),
        });
        break;

      case "response.audio.context":
        this.pendingAudioCtx = {
          runId: String(data.run_id ?? ""),
          turnId: String(data.turn_id ?? ""),
          chunkId: String(data.chunk_id ?? ""),
          durationMs: typeof data.duration_ms === "number" ? data.duration_ms : undefined,
        };
        break;

      case "response.audio.done":
        this.emit("response.audio.done", {
          runId: String(data.run_id ?? ""),
          turnId: String(data.turn_id ?? ""),
        });
        break;

      case "response.audio.stop": {
        this.pendingAudioCtx = null;
        const reason = typeof data.reason === "string" && data.reason.trim() ? data.reason.trim() : "unknown";
        const runId = String(data.run_id ?? "");
        const level = reason === "playback_failed" ? "error" : "warn";
        this.emit("log", level, `MOSS response.audio.stop (run=${runId.slice(0, 8)}, reason=${reason})`);
        this.emit("response.interrupt", {
          runId,
          turnId: String(data.turn_id ?? ""),
          reason,
          sourceEvent: "response.audio.stop",
          serverTs: Date.now(),
        });
        break;
      }

      case "response.interrupted": {
        this.pendingAudioCtx = null;
        const reason = typeof data.reason === "string" && data.reason.trim() ? data.reason.trim() : "unknown";
        const runId = String(data.run_id ?? "");
        this.emit("log", "warn", `MOSS response.interrupted (run=${runId.slice(0, 8)}, reason=${reason})`);
        this.emit("response.interrupt", {
          runId,
          turnId: String(data.turn_id ?? ""),
          reason,
          sourceEvent: "response.interrupted",
          serverTs: Date.now(),
        });
        break;
      }

      case "response.ended": {
        const rawStatus =
          typeof data.status === "string" && data.status.trim() ? data.status.trim() : null;
        this.emit("response.ended", {
          runId: String(data.run_id ?? ""),
          turnId: String(data.turn_id ?? ""),
          status: rawStatus ?? "unknown",
          rawStatus,
          itemId: data.item_id ? String(data.item_id) : undefined,
        });
        break;
      }

      case "pong": {
        if (typeof data.client_timestamp === "number") {
          const rtt = Math.max(0, Date.now() - data.client_timestamp);
          this.emit("rtt", rtt);
        }
        break;
      }

      case "session.closing":
        this.emit("log", "warn", `MOSS session closing: ${data.reason ?? data.code}`);
        break;

      case "session.closed": {
        const usage = data.usage as UsageSummary | undefined;
        this.emit("session.closed", {
          sessionId: String(data.session_id ?? this.sessionId ?? ""),
          usage,
        });
        if (this.closeResolve) {
          this.closeResolve();
          this.closeResolve = null;
        }
        break;
      }

      case "error": {
        const errCode = data.error?.code ?? "unknown";
        const errMsg = data.error?.message ?? JSON.stringify(data);
        const nonFatal =
          errCode === "unsupported_control" ||
          errCode === "invalid_response_request" ||
          errCode === "invalid_public_request";
        this.emit("log", nonFatal ? "warn" : "error", `MOSS error [${errCode}]: ${errMsg}`);
        if (!nonFatal) {
          this.emit("status", { state: "error", message: `${errCode}: ${errMsg}` });
        }
        break;
      }

      default:
        break;
    }
  }

  private handleBinaryAudio(pcm: Uint8Array): void {
    const ctx = this.pendingAudioCtx;
    this.pendingAudioCtx = null;
    if (!ctx) return;
    const durationMs =
      ctx.durationMs ?? (pcm.byteLength / 2 / this.outputSampleRate) * 1000;
    const evt: MossAudioChunkEvent = {
      runId: ctx.runId,
      turnId: ctx.turnId,
      chunkId: ctx.chunkId,
      sampleRate: this.outputSampleRate,
      durationMs,
      recvTs: Date.now(),
      pcm,
    };
    this.emit("audio", evt);
  }

  private buildSessionPayload(): Record<string, any> {
    const persona: Record<string, any> = {
      name: this.config.name || "苏晚",
      prompt: this.config.prompt || "",
    };
    if (this.config.aliases && this.config.aliases.length > 0) {
      persona.aliases = this.config.aliases.filter(Boolean);
    }

    const session: Record<string, any> = {
      persona,
      instructions: this.config.instructions ?? "",
    };

    const scenarioObj: Record<string, string> = {};
    if (
      this.config.scenarioPreset === "eager" ||
      this.config.scenarioPreset === "normal" ||
      this.config.scenarioPreset === "cautious"
    ) {
      scenarioObj.preset = this.config.scenarioPreset;
    }
    if (this.config.scenarioDescription && this.config.scenarioDescription.trim()) {
      scenarioObj.description = this.config.scenarioDescription.trim().slice(0, 4000);
    }
    if (Object.keys(scenarioObj).length > 0) {
      session.scenario = scenarioObj;
    }

    const replyLang = normalizeReplyLanguage(this.config.replyLanguage);
    if (replyLang) {
      session.reply_language = replyLang;
    }

    const idleSec = typeof this.config.idleTimeoutS === "number" ? Math.round(this.config.idleTimeoutS) : 0;
    if (idleSec >= 5) {
      session.idle_timeout_s = Math.min(60, idleSec);
      const wakeType: WakePolicyType =
        this.config.wakePolicy === "speech_and_vision" || this.config.wakePolicy === "none"
          ? this.config.wakePolicy
          : "speech";
      session.wake_policy = { type: wakeType };
    } else if (this.config.idleTimeoutS !== undefined) {
      // Explicitly disable standby; omit wake_policy so session starts active immediately
      session.idle_timeout_s = 0;
    }

    return session;
  }

  private sendSessionUpdate(): void {
    this.sendJson({
      action: "session.update",
      session: this.buildSessionPayload(),
    });
  }

  private applyInitialMediaOutput(): void {
    const lead = this.config.deliveryLeadMs;
    const vol = this.config.volumeDb;
    const speed = this.config.speechSpeed;

    const basePayload: Record<string, any> = { action: "media.output.configure" };
    let hasBase = false;
    if (typeof lead === "number" && (lead === 0 || (lead >= 300 && lead <= 10000))) {
      if (lead > 0) {
        basePayload.delivery_lead_ms = Math.round(lead);
        hasBase = true;
      }
    }
    if (typeof vol === "number" && vol >= -20 && vol <= 16 && vol !== 0) {
      basePayload.volume_db = Number(vol.toFixed(1));
      hasBase = true;
    }
    if (hasBase) {
      if (basePayload.delivery_lead_ms !== undefined) this.lastAppliedLeadMs = basePayload.delivery_lead_ms;
      if (basePayload.volume_db !== undefined) this.lastAppliedVolDb = basePayload.volume_db;
      this.sendJson(basePayload);
    }

    // Send speed separately so unsupported_control on speed never blocks delivery_lead_ms!
    if (typeof speed === "number" && speed >= 0.5 && speed <= 1.5 && Math.abs(speed - 1.0) > 0.01) {
      this.lastAppliedSpeed = Number(speed.toFixed(2));
      this.sendJson({
        action: "media.output.configure",
        speed: this.lastAppliedSpeed,
      });
    } else {
      this.lastAppliedSpeed = 1.0;
    }
  }

  configureMediaOutput(opts: { deliveryLeadMs?: number; speed?: number; volumeDb?: number }): void {
    if (opts.deliveryLeadMs !== undefined) this.config.deliveryLeadMs = opts.deliveryLeadMs;
    if (opts.speed !== undefined) this.config.speechSpeed = opts.speed;
    if (opts.volumeDb !== undefined) this.config.volumeDb = opts.volumeDb;
    if (!this.isOpen) return;

    const basePayload: Record<string, any> = { action: "media.output.configure" };
    let hasBase = false;
    if (typeof opts.deliveryLeadMs === "number") {
      const clamped = opts.deliveryLeadMs <= 0 ? 0 : Math.min(10000, Math.max(300, Math.round(opts.deliveryLeadMs)));
      if (clamped !== this.lastAppliedLeadMs) {
        basePayload.delivery_lead_ms = clamped;
        this.lastAppliedLeadMs = clamped;
        hasBase = true;
      }
    }
    if (typeof opts.volumeDb === "number") {
      const clampedVol = Math.min(16, Math.max(-20, Number(opts.volumeDb.toFixed(1))));
      if (clampedVol !== this.lastAppliedVolDb) {
        basePayload.volume_db = clampedVol;
        this.lastAppliedVolDb = clampedVol;
        hasBase = true;
      }
    }
    if (hasBase) this.sendJson(basePayload);

    if (typeof opts.speed === "number") {
      const clampedSpd = Math.min(1.5, Math.max(0.5, Number(opts.speed.toFixed(2))));
      if (this.lastAppliedSpeed === undefined || Math.abs(clampedSpd - this.lastAppliedSpeed) > 0.005) {
        this.lastAppliedSpeed = clampedSpd;
        this.sendJson({
          action: "media.output.configure",
          speed: clampedSpd,
        });
      }
    }
  }

  injectMessage(role: "user" | "assistant", content: string, itemId?: string): void {
    if (!this.isOpen) return;
    const text = content.trim().slice(0, 8000);
    if (!text) return;
    const item: Record<string, any> = {
      type: "message",
      role,
      content: text,
    };
    if (itemId && !itemId.startsWith("item_")) {
      item.id = itemId.slice(0, 64);
    }
    this.sendJson({
      action: "conversation.item.create",
      item,
    });
  }

  createResponse(opts: {
    speech?: string;
    instructions?: string;
    interrupt?: boolean;
    eventId?: string;
  }): string | null {
    if (!this.isOpen) return null;
    const eventId = opts.eventId || `momo-evt-${Date.now()}-${++this.eventSeq}`;
    const response: Record<string, any> = {
      interrupt: Boolean(opts.interrupt),
    };
    if (opts.speech && opts.speech.trim()) {
      response.speech = opts.speech.trim().slice(0, 2000);
    } else if (opts.instructions && opts.instructions.trim()) {
      response.instructions = opts.instructions.trim().slice(0, 4000);
    } else {
      return null;
    }
    this.sendJson({
      action: "response.create",
      event_id: eventId,
      response,
    });
    return eventId;
  }

  cancelResponse(opts?: { runId?: string; eventId?: string }): void {
    if (!this.isOpen) return;
    const payload: Record<string, any> = { action: "response.cancel" };
    if (opts?.runId) {
      payload.run_id = opts.runId;
    } else if (opts?.eventId) {
      payload.event_id = opts.eventId;
    }
    this.sendJson(payload);
  }

  updateConfig(partial: Partial<PersonaConfig>): void {
    this.config = { ...this.config, ...partial };
    if (!this.isOpen) return;
    if (partial.voiceName) {
      this.sendJson({ action: "change_voice", voice_name: partial.voiceName });
    }
    const sessionChanged =
      partial.name !== undefined ||
      partial.aliases !== undefined ||
      partial.prompt !== undefined ||
      partial.instructions !== undefined ||
      partial.scenarioPreset !== undefined ||
      partial.scenarioDescription !== undefined ||
      partial.replyLanguage !== undefined ||
      partial.idleTimeoutS !== undefined ||
      partial.wakePolicy !== undefined;
    if (sessionChanged) {
      this.sendSessionUpdate();
    }
    if (
      partial.deliveryLeadMs !== undefined ||
      partial.speechSpeed !== undefined ||
      partial.volumeDb !== undefined
    ) {
      this.configureMediaOutput({
        deliveryLeadMs: partial.deliveryLeadMs,
        speed: partial.speechSpeed,
        volumeDb: partial.volumeDb,
      });
    }
  }

  setMicState(enabled: boolean): void {
    if (!this.isOpen) return;
    this.sendJson({ action: "mic_state", enabled });
  }

  setVideoState(source: VideoSource, enabled: boolean): void {
    if (!this.isOpen) return;
    if (enabled && !this.videoConfig?.codec) {
      // Negotiate video on demand if not yet negotiated
      this.enableVideo = true;
      if (!this.taggedMode) {
        this.sendJson({ action: "media.mode", binary_protocol: "tagged-v1" });
        this.taggedMode = true;
      }
      const videoIntervalMs = Math.min(
        5000,
        Math.max(200, Math.round(this.config.videoIntervalMs ?? 500))
      );
      this.sendJson({
        action: "media.configure",
        video: {
          stream: {
            codecs: ["vp8"],
            fps: 10,
            bitrate_kbps: 800,
            max_long_side: 960,
          },
          interval_ms: videoIntervalMs,
        },
      });
      // Wait briefly for media.configured, caller can re-enable once configured
      this.once("status", () => {
        if (this.videoConfig?.codec && this.isOpen) {
          this.sendJson({ action: "video.state", source, enabled: true });
        }
      });
      return;
    }
    this.sendJson({ action: "video.state", source, enabled });
  }

  sendAudioPcm16(pcmBytes: Uint8Array): void {
    if (!this.isOpen || pcmBytes.byteLength === 0) return;
    // Track exact 16kHz PCM16 mono samples actually delivered to THIS MOSS session
    this.sentAudioSamples16k += BigInt(Math.floor(pcmBytes.byteLength / 2));
    if (this.taggedMode) {
      const tagged = new Uint8Array(1 + pcmBytes.byteLength);
      tagged[0] = 0x00;
      tagged.set(pcmBytes, 1);
      this.ws!.send(tagged);
    } else {
      this.ws!.send(pcmBytes);
    }
  }

  sendTaggedVideoPacket(packet: Uint8Array): void {
    if (!this.isOpen || !this.taggedMode || !this.videoConfig?.codec || this.standbyVideoPaused) return;
    const isKeyFrame = packet.byteLength >= 10 && (packet[9] & 0x01) === 0x01;
    // While user is actively speaking, suppress redundant P-frames but ALLOW standalone
    // keyframes (throttled to >=280ms) so MOSS's 300ms vision sampler ingests updated frames
    // BEFORE input.speech.stopped fires (prevents citing old math equations on short prompts!).
    if (this.userSpeechActive) {
      if (!isKeyFrame) return;
      const now = Date.now();
      if (now - this.lastSpeechKeyframeTs < 280) return;
      this.lastSpeechKeyframeTs = now;
    }
    // Re-stamp the 8-byte uint64 LE captureSamples header [1..8] with THIS MOSS session's exact
    // delivered 16kHz audio sample clock so audio/video timestamps never drift across handshake or retries!
    if (packet.byteLength >= 10) {
      const stamped = new Uint8Array(packet.byteLength);
      stamped.set(packet);
      const view = new DataView(stamped.buffer, stamped.byteOffset, stamped.byteLength);
      view.setBigUint64(1, this.sentAudioSamples16k, true);
      this.videoFramesSent += 1;
      if (isKeyFrame) {
        this.emitTrace("out", "video.keyframe", { keyFrame: true });
      }
      this.ws!.send(stamped);
      return;
    }
    this.videoFramesSent += 1;
    this.ws!.send(packet);
  }

  get isStandbyPaused(): boolean {
    return this.standbyPaused;
  }

  get currentAudioSamples16k(): number {
    return Number(this.sentAudioSamples16k);
  }

  sendPlaybackChunkCompleted(runId: string, turnId: string, chunkId: string): void {
    if (!this.isOpen) return;
    this.sendJson({
      action: "playback.chunk.completed",
      run_id: runId,
      turn_id: turnId,
      chunk_id: chunkId,
    });
  }

  sendPlaybackCompleted(runId: string, turnId: string): void {
    if (!this.isOpen) return;
    this.sendJson({
      action: "playback.completed",
      run_id: runId,
      turn_id: turnId,
    });
  }

  sendPlaybackStopped(runId: string, turnId: string, playedAudioMs: number): void {
    if (!this.isOpen) return;
    this.sendJson({
      action: "playback.stopped",
      run_id: runId,
      turn_id: turnId,
      played_audio_ms: Math.max(0, Math.round(playedAudioMs)),
    });
  }

  async closeGracefully(): Promise<void> {
    if (!this.ws) return;
    this.closingGracefully = true;
    this.emit("status", { state: "closing" });
    if (this.ws.readyState === WebSocket.OPEN) {
      this.sendJson({ action: "session.close" });
      await new Promise<void>((resolve) => {
        this.closeResolve = resolve;
        setTimeout(() => {
          resolve();
        }, 4500);
      });
    }
    if (this.ws && this.ws.readyState !== WebSocket.CLOSED) {
      this.ws.close();
    }
    this.ws = null;
    this.emit("status", { state: "idle" });
  }

  private sendJson(payload: Record<string, any>): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      const action = String(payload.action || "");
      if (action && action !== "ping" && action !== "playback.chunk.completed") {
        this.emitTrace("out", action, {
          runId: payload.run_id ? String(payload.run_id) : undefined,
          turnId: payload.turn_id ? String(payload.turn_id) : undefined,
          reason: payload.reason ? String(payload.reason) : undefined,
        });
      }
      this.ws.send(JSON.stringify(payload));
    }
  }
}
