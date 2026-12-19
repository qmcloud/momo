import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import WebSocket from "ws";
import {
  BIN_TAG,
  MOMO_AVATAR_PROTOCOL,
  encodeAvatarAudioInput,
  peekPacketMeta,
  type AvatarModelType,
  type AvatarServerInfo,
  type AvatarVideoChunkMeta,
} from "@momo/protocol";

const HEARTBEAT_INTERVAL_MS = 4000;
const HEARTBEAT_STALE_MS = 12000;
const HEARTBEAT_BINDING_STALE_MS = 35000;

export class AvatarServerClient extends EventEmitter {
  private ws: WebSocket | null = null;
  private url: string;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private disposed = false;
  private lastActivityTs = 0;
  private lastPongTs = 0;
  private avatarBindStartTs = 0;
  private avatarReadyTs = 0;
  private bakedAvatarKey: string | null = null;
  private bindingAvatarKey: string | null = null;
  private bindingAvatarId: string | null = null;
  private bindingImageHash: string | null = null;
  private avatarEpoch = 0;
  private desiredAvatar: {
    avatarId: string;
    imageBase64: string;
    modelType: AvatarModelType;
    hash: string;
  } | null = null;

  public info: AvatarServerInfo;

  constructor(url: string) {
    super();
    this.url = url;
    this.info = {
      connected: false,
      url,
      backend: "disconnected",
      modelType: "pro",
      gpu: "unknown",
      fps: 25,
      sliceFrames: 24,
      sliceMs: 960,
      bindState: "idle",
      avatarEpoch: 0,
    };
  }

  get currentAvatarEpoch(): number {
    return this.avatarEpoch;
  }

  get hasDesiredAvatar(): boolean {
    return this.desiredAvatar !== null;
  }

  get desiredAvatarInfo(): { avatarId: string; hash: string } | null {
    if (!this.desiredAvatar) return null;
    return { avatarId: this.desiredAvatar.avatarId, hash: this.desiredAvatar.hash };
  }

  get isReadyForDesiredAvatar(): boolean {
    if (!this.isConnected || this.info.bindState !== "ready") return false;
    if (!this.desiredAvatar) return true;
    return this.info.boundImageHash === this.desiredAvatar.hash;
  }

  get diagnosticsMeta() {
    return {
      lastPongAgeMs: this.lastPongTs ? Date.now() - this.lastPongTs : null,
      lastActivityAgeMs: this.lastActivityTs ? Date.now() - this.lastActivityTs : null,
      avatarBindStartTs: this.avatarBindStartTs || null,
      avatarReadyTs: this.avatarReadyTs || null,
      bakedAvatarKey: this.bakedAvatarKey,
      bindState: this.info.bindState ?? "idle",
      boundAvatarId: this.info.boundAvatarId ?? null,
      boundImageHash: this.info.boundImageHash ?? null,
      desiredAvatarId: this.info.desiredAvatarId ?? null,
      desiredImageHash: this.info.desiredImageHash ?? null,
      avatarEpoch: this.avatarEpoch,
      bindError: this.info.bindError ?? null,
      rttMs: this.info.rttMs ?? null,
    };
  }

  connect(newUrl?: string): void {
    if (newUrl && newUrl !== this.url) {
      this.url = newUrl;
      this.info.url = newUrl;
    }
    this.disposed = false;
    this.clearReconnect();
    this.clearHeartbeat();
    this.bakedAvatarKey = null;
    this.bindingAvatarKey = null;
    this.bindingAvatarId = null;
    this.bindingImageHash = null;

    if (this.ws) {
      this.ws.removeAllListeners();
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    if (this.info.connected || this.info.bindState !== "idle") {
      this.info = {
        ...this.info,
        connected: false,
        backend: "disconnected",
        bindState: "idle",
        boundAvatarId: undefined,
        boundImageHash: undefined,
        bindError: undefined,
        rttMs: undefined,
      };
      this.emit("status", this.info);
    }

    try {
      const ws = new WebSocket(this.url);
      this.ws = ws;

      ws.on("open", () => {
        this.lastActivityTs = Date.now();
        this.lastPongTs = Date.now();
        ws.send(
          JSON.stringify({
            type: "hello",
            protocol: MOMO_AVATAR_PROTOCOL,
            enable_send_telemetry: true,
          })
        );
        this.emit("log", "info", `Connected to Avatar Server: ${this.url}`);
        this.startHeartbeat();
      });

      ws.on("message", (raw: WebSocket.RawData, isBinary: boolean) => {
        this.lastActivityTs = Date.now();
        if (isBinary) {
          const buf = Buffer.isBuffer(raw)
            ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
            : new Uint8Array(raw as ArrayBuffer);
          const tag = buf[0];
          if (tag === BIN_TAG.AVATAR_VIDEO_CHUNK) {
            // Strict P0 guard: NEVER emit in-flight video chunks belonging to an old character
            // while a newly selected character is binding or mismatched!
            if (!this.isReadyForDesiredAvatar) {
              return;
            }
            const meta = peekPacketMeta<AvatarVideoChunkMeta>(buf);
            this.emit("video_chunk", buf, meta, this.avatarEpoch);
          } else if (tag === BIN_TAG.AVATAR_IDLE_LOOP) {
            // Only forward idle loop when it belongs to the currently desired & bound character!
            if (this.isReadyForDesiredAvatar) {
              this.emit("idle_loop", buf, this.avatarEpoch);
            }
          }
          return;
        }
        try {
          const msg = JSON.parse(raw.toString("utf8")) as Record<string, any>;
          this.handleJson(msg);
        } catch (err) {
          this.emit("log", "error", `Avatar JSON parse error: ${String(err)}`);
        }
      });

      ws.on("error", () => {
        // handled on close
      });

      ws.on("close", () => {
        this.clearHeartbeat();
        const wasConnected = this.info.connected;
        this.bakedAvatarKey = null;
        this.bindingAvatarKey = null;
        this.bindingAvatarId = null;
        this.bindingImageHash = null;
        this.info = {
          ...this.info,
          connected: false,
          backend: "disconnected",
          bindState: "idle",
          boundAvatarId: undefined,
          boundImageHash: undefined,
          bindError: undefined,
          rttMs: undefined,
        };
        if (wasConnected) {
          this.emit("log", "warn", `Avatar Server disconnected (${this.url}), retrying...`);
        }
        this.emit("status", this.info);
        if (!this.disposed) {
          this.reconnectTimer = setTimeout(() => this.connect(), 2500);
        }
      });
    } catch (err) {
      this.emit("log", "error", `Avatar connect failed: ${String(err)}`);
      if (!this.disposed) {
        this.reconnectTimer = setTimeout(() => this.connect(), 2500);
      }
    }
  }

  private startHeartbeat(): void {
    this.clearHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      const now = Date.now();
      const staleLimit =
        this.info.bindState === "binding" ? HEARTBEAT_BINDING_STALE_MS : HEARTBEAT_STALE_MS;
      if (this.lastActivityTs > 0 && now - this.lastActivityTs > staleLimit) {
        this.emit(
          "log",
          "warn",
          `Avatar 隧道心跳超时 (${Math.round((now - this.lastActivityTs) / 1000)}s 无响应)，主动断开并重连...`
        );
        try {
          this.ws.terminate();
        } catch {
          // ignore
        }
        return;
      }
      try {
        this.ws.send(JSON.stringify({ type: "ping", ts: now }));
      } catch {
        // close handler will reconnect
      }
    }, HEARTBEAT_INTERVAL_MS);
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private handleJson(msg: Record<string, any>): void {
    switch (msg.type) {
      case "ready": {
        const wasConnected = this.info.connected;
        this.info = {
          connected: true,
          url: this.url,
          backend: String(msg.backend ?? "unknown"),
          modelType: (msg.model_type === "lite" ? "lite" : "pro") as AvatarModelType,
          gpu: String(msg.gpu ?? "unknown"),
          fps: Number(msg.fps ?? 25),
          sliceFrames: Number(msg.slice_frames ?? 24),
          sliceMs: Number(msg.slice_ms ?? 960),
          benchmarkFps: typeof msg.benchmark_fps === "number" ? msg.benchmark_fps : undefined,
          benchmarkRtf: typeof msg.benchmark_rtf === "number" ? msg.benchmark_rtf : undefined,
          bindState: this.bakedAvatarKey ? "ready" : "idle",
          boundAvatarId: this.bakedAvatarKey ? this.info.boundAvatarId : undefined,
          boundImageHash: this.bakedAvatarKey ? this.info.boundImageHash : undefined,
          desiredAvatarId: this.desiredAvatar?.avatarId,
          desiredImageHash: this.desiredAvatar?.hash,
          bindError: undefined,
          rttMs: this.info.rttMs,
        };
        if (!wasConnected) {
          const targetAvatar = this.desiredAvatar;
          this.emit("status", this.info);
          this.emit(
            "log",
            "info",
            `Avatar Ready: ${this.info.backend} (${this.info.modelType}) on ${this.info.gpu}`
          );
          if (targetAvatar && targetAvatar === this.desiredAvatar) {
            this.setDesiredAvatar(
              targetAvatar.avatarId,
              targetAvatar.imageBase64,
              this.info.modelType,
              true
            );
          }
        }
        break;
      }
      case "avatar_ready": {
        this.avatarReadyTs = Date.now();
        const completedHash =
          typeof msg.image_hash === "string" && msg.image_hash.trim()
            ? msg.image_hash.trim().slice(0, 16)
            : this.bindingImageHash;
        const completedAvatarId = String(msg.avatar_id ?? this.bindingAvatarId ?? "");
        const completedKey = this.bindingAvatarKey;
        this.bindingAvatarKey = null;
        this.bindingAvatarId = null;
        this.bindingImageHash = null;

        // If user switched to a newer portrait while this bind was in flight, immediately bind the latest!
        if (this.desiredAvatar && completedHash && completedHash !== this.desiredAvatar.hash) {
          this.emit(
            "log",
            "warn",
            `忽略过期角色绑定完成 (${completedAvatarId}#${completedHash.slice(0, 6)})，切换绑定最新角色 ${this.desiredAvatar.avatarId}#${this.desiredAvatar.hash.slice(0, 6)}`
          );
          this.setDesiredAvatar(
            this.desiredAvatar.avatarId,
            this.desiredAvatar.imageBase64,
            this.info.modelType,
            true
          );
          break;
        }

        if (completedKey) {
          this.bakedAvatarKey = completedKey;
        }
        this.info = {
          ...this.info,
          bindState: "ready",
          boundAvatarId: completedAvatarId || this.desiredAvatar?.avatarId,
          boundImageHash: completedHash || this.desiredAvatar?.hash,
          bindError: undefined,
        };
        this.emit("status", this.info);
        const wallMs = this.avatarBindStartTs ? this.avatarReadyTs - this.avatarBindStartTs : 0;
        const cacheTag = msg.cache_hit ? " · 命中缓存" : "";
        this.emit(
          "log",
          "info",
          `Avatar baked: ${this.info.boundAvatarId} [${(this.info.boundImageHash || "").slice(0, 8)}] (${msg.idle_frames ?? 0} idle frames · server ${msg.bake_ms ?? 0}ms · wall ${wallMs}ms${cacheTag})`
        );
        break;
      }
      case "interrupted": {
        this.emit("interrupted", {
          runId: String(msg.run_id ?? ""),
          turnId: String(msg.turn_id ?? ""),
          flushMs: Number(msg.flush_ms ?? 0),
        });
        break;
      }
      case "turn_done": {
        this.emit("turn_done", {
          runId: String(msg.run_id ?? ""),
          turnId: String(msg.turn_id ?? ""),
          totalChunks: Number(msg.total_chunks ?? 0),
        });
        break;
      }
      case "chunk_sent": {
        this.emit("chunk_sent", {
          runId: String(msg.run_id ?? ""),
          chunkSeq: Number(msg.chunk_seq ?? 0),
          sendEnqueueTs: typeof msg.send_enqueue_ts === "number" ? msg.send_enqueue_ts : undefined,
          sendStartTs: typeof msg.send_start_ts === "number" ? msg.send_start_ts : undefined,
          sendDoneTs: typeof msg.send_done_ts === "number" ? msg.send_done_ts : undefined,
        });
        break;
      }
      case "pong": {
        this.lastPongTs = Date.now();
        if (typeof msg.ts === "number") {
          const rttMs = Math.max(0, this.lastPongTs - msg.ts);
          this.info = { ...this.info, rttMs };
          this.emit("rtt", rttMs);
        }
        break;
      }
      case "error": {
        const errText = String(msg.message ?? JSON.stringify(msg));
        if (this.info.bindState === "binding" || msg.stage === "set_avatar") {
          this.bindingAvatarKey = null;
          this.bindingAvatarId = null;
          this.bindingImageHash = null;
          this.bakedAvatarKey = null;
          this.info = {
            ...this.info,
            bindState: "error",
            boundAvatarId: undefined,
            boundImageHash: undefined,
            bindError: errText,
          };
          this.emit("status", this.info);
        }
        this.emit("log", "error", `Avatar Server error: ${errText}`);
        break;
      }
      default:
        break;
    }
  }

  get isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN && this.info.connected;
  }

  setDesiredAvatar(
    avatarId: string,
    imageBase64: string,
    modelType?: AvatarModelType,
    force = false
  ): { hash: string; sent: boolean; changed: boolean } {
    const resolvedModel = modelType ?? this.info.modelType ?? "pro";
    const rawBuf = Buffer.from(imageBase64, "base64");
    const hash = crypto.createHash("sha256").update(rawBuf).digest("hex").slice(0, 16);
    const key = `${resolvedModel}:${hash}`;
    const prevHash = this.desiredAvatar?.hash ?? null;
    const hashChanged = prevHash !== hash;
    const changed = hashChanged || this.desiredAvatar?.avatarId !== avatarId;

    if (hashChanged) {
      this.avatarEpoch += 1;
      this.bakedAvatarKey = null;
      this.bindingAvatarKey = null;
      this.bindingAvatarId = null;
      this.bindingImageHash = null;
    }

    this.desiredAvatar = { avatarId, imageBase64, modelType: resolvedModel, hash };
    this.info = {
      ...this.info,
      desiredAvatarId: avatarId,
      desiredImageHash: hash,
      avatarEpoch: this.avatarEpoch,
      ...(hashChanged ? { boundAvatarId: undefined, boundImageHash: undefined } : {}),
    };

    if (!this.isConnected) {
      if (changed) {
        this.bakedAvatarKey = null;
        this.bindingAvatarKey = null;
        this.info = {
          ...this.info,
          bindState: "idle",
          boundAvatarId: undefined,
          boundImageHash: undefined,
          bindError: undefined,
        };
        this.emit("status", this.info);
      }
      return { hash, sent: false, changed };
    }

    if (!force && (this.bakedAvatarKey === key || this.bindingAvatarKey === key)) {
      // Exact same content hash is already baked or currently binding on this GPU connection!
      if (this.bakedAvatarKey === key && this.info.boundAvatarId !== avatarId) {
        this.info = { ...this.info, boundAvatarId: avatarId };
        this.emit("status", this.info);
      }
      return { hash, sent: false, changed };
    }

    this.bindingAvatarKey = key;
    this.bindingAvatarId = avatarId;
    this.bindingImageHash = hash;
    this.avatarBindStartTs = Date.now();
    this.info = {
      ...this.info,
      bindState: "binding",
      boundAvatarId: undefined,
      boundImageHash: undefined,
      bindError: undefined,
    };
    this.emit("status", this.info);
    this.ws!.send(
      JSON.stringify({
        type: "set_avatar",
        avatar_id: avatarId,
        image_hash: hash,
        image_base64: imageBase64,
        model_type: resolvedModel,
        request_idle: true,
      })
    );
    return { hash, sent: true, changed };
  }

  setAvatar(
    avatarId: string,
    imageBase64: string,
    modelType: AvatarModelType = "pro",
    force = false
  ): boolean {
    return this.setDesiredAvatar(avatarId, imageBase64, modelType, force).sent;
  }

  retryBind(): boolean {
    if (!this.desiredAvatar || !this.isConnected) return false;
    this.bakedAvatarKey = null;
    this.bindingAvatarKey = null;
    return this.setDesiredAvatar(
      this.desiredAvatar.avatarId,
      this.desiredAvatar.imageBase64,
      this.info.modelType,
      true
    ).sent;
  }

  sendAudioChunk(runId: string, turnId: string, chunkId: string, pcm16k: Uint8Array): number {
    const sendTs = Date.now();
    if (!this.isConnected) return sendTs;
    const packet = encodeAvatarAudioInput(
      { run_id: runId, turn_id: turnId, chunk_id: chunkId, sample_rate: 16000, gw_send_ts: sendTs },
      pcm16k
    );
    this.ws!.send(packet);
    return sendTs;
  }

  sendInterrupt(runId: string, turnId: string): void {
    if (!this.isConnected) return;
    this.ws!.send(JSON.stringify({ type: "interrupt", run_id: runId, turn_id: turnId }));
  }

  sendEndTurn(runId: string, turnId: string): void {
    if (!this.isConnected) return;
    this.ws!.send(JSON.stringify({ type: "end_turn", run_id: runId, turn_id: turnId }));
  }

  dispose(): void {
    this.disposed = true;
    this.clearReconnect();
    this.clearHeartbeat();
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }

  private clearReconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}
