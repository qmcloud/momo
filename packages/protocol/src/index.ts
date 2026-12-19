export const MOMO_AVATAR_PROTOCOL = "momo-avatar-v1" as const;

export const BIN_TAG = {
  // Browser -> Gateway
  MIC_AUDIO_PCM16: 0x01,
  VIDEO_CAMERA: 0x05,
  VIDEO_SCREEN: 0x06,
  // Gateway -> Browser (and Avatar Server -> Gateway for 0x20 / 0x21)
  DIRECT_AUDIO_CHUNK: 0x10,
  VIDU_MONITOR_PCM: 0x11,
  AVATAR_VIDEO_CHUNK: 0x20,
  AVATAR_IDLE_LOOP: 0x21,
  // Gateway -> Avatar Server
  AVATAR_AUDIO_INPUT: 0x30,
  // Gateway -> Browser: LocAvatar fMP4 (H.264 + AAC) media fragments
  LOCAVATAR_MEDIA: 0x40,
} as const;

export type RenderMode = "voice" | "avatar" | "vidu";
export type BrainBackend = "moss" | "locavatar";
export type TransportMode = "ws" | "livekit";
export type AppMode = "1v1" | "live";
export type AvatarModelType = "pro" | "lite";
export type VideoSource = "camera" | "screen";
export type ViduModel = "vidu-s2" | "vidu-s3";
export type ViduResolution = "720p" | "1080p";

export interface ViduSessionConfig {
  model: ViduModel;
  resolution?: ViduResolution;
  avatarId?: string;
  enableActionLib?: boolean;
  actionLibraryId?: string;
  enableRecording?: boolean;
  rtmpUrls?: string[];
}

export interface ViduRtcCredentials {
  source: "managed" | "customer";
  provider: "artc" | "trtc" | "agora" | "volcengine";
  appId: string;
  channelId: string;
  userId: string;
  token: string;
  expireAt?: number | string;
}

export interface ViduSessionStatus {
  phase: "idle" | "creating" | "connecting" | "live" | "stopping" | "unconfirmed" | "error";
  liveId?: string;
  lastLiveId?: string;
  platformStatus?: string;
  model?: string;
  resolution?: string;
  startedAt?: number;
  audioFedSec?: number;
  message?: string;
}

export interface ViduCreditsSummary {
  totalRemain: number;
  totalAmount: number;
  packages: Array<{
    id: string;
    name: string;
    remain: number;
    amount: number;
    validTo?: string;
  }>;
}

export interface ViduActionQueueItem {
  id: string;
  text: string;
  priority: "high" | "normal";
  source?: string;
  ts: number;
  status: "queued" | "running" | "done" | "cancelled";
}

export interface ViduActionQueueState {
  active: ViduActionQueueItem | null;
  queued: ViduActionQueueItem[];
  recent: ViduActionQueueItem[];
}

export interface StageControlState {
  fit: "9x16" | "fill";
  showAiLabel: boolean;
  showHud: boolean;
  presenting?: boolean;
  commandSeq: number;
  lastCommand?: "hangup" | "resubscribe" | "sync";
}

export interface LiveRoomStats {
  totalDanmaku: number;
  totalGifts: number;
  totalGiftCount: number;
  totalActions: number;
  totalIdleNudges: number;
  pendingQueue: number;
  idleChatterSec: number;
}

export type PlaybackAckMode = "client" | "server";
export type ScenarioPreset = "eager" | "normal" | "cautious";
export type WakePolicyType = "speech" | "speech_and_vision" | "none";
export type ReplyLanguage = "auto" | "zh" | "en" | "ja" | "ko" | "de" | "fr" | "es";
export type DanmakuType = "chat" | "gift" | "enter" | "superchat";

export interface DanmakuEvent {
  id: string;
  ts: number;
  user: string;
  content: string;
  danmakuType: DanmakuType;
  gift?: string;
  count?: number;
  source: string;
  interrupt?: boolean;
  status: "received" | "queued" | "dispatched";
}

export interface PersonaConfig {
  name: string;
  aliases?: string[];
  prompt: string;
  instructions: string;
  voiceName: string;
  model: string;
  playbackMode?: PlaybackAckMode;
  // MOSS-Live 1.1 controls
  scenarioPreset?: ScenarioPreset;
  scenarioDescription?: string;
  replyLanguage?: ReplyLanguage;
  idleTimeoutS?: number; // 0 = off, 5..60 = standby enabled
  wakePolicy?: WakePolicyType;
  deliveryLeadMs?: number; // 0 = server default, 300..10000
  speechSpeed?: number; // 0.5..1.5 (1.0 default)
  volumeDb?: number; // -20..16 (0 default)
  videoIntervalMs?: number; // 200..5000 (default 500 for responsive vision)
}

export interface DirectAudioMeta {
  runId: string;
  turnId: string;
  chunkId: string;
  sampleRate: number;
  durationMs: number;
}

export interface LocAvatarSessionStatus {
  phase: "idle" | "connecting" | "ready" | "reconnecting" | "error";
  connected: boolean;
  bridgeUrl?: string;
  sessionActive?: boolean;
  engine?: string;
  language?: string;
  queueDepth?: number;
  subscribers?: number;
  rtmpActive?: boolean;
  message?: string;
  lastError?: string;
  epoch?: number;
  ownerId?: string | null;
  reconnects?: number;
  sayDropped?: number;
  rtmpDropped?: number;
  rtmpRestarts?: number;
  /** Current GPU session uptime (ms) when a session is open. */
  sessionDurationMs?: number;
  /** Estimated cost (CNY) of the current session when `LOCAVATAR_GPU_HOURLY_COST_CNY` is set. */
  sessionCostCny?: number;
  /** Accumulated estimated cost (CNY) across sessions since the gateway started. */
  sessionCostCnyTotal?: number;
  /** Optional GPU telemetry (requires bridge-side status fields; undefined when absent). */
  gpuMemoryUsedMb?: number;
  gpuMemoryTotalMb?: number;
  gpuFps?: number;
}

export interface LocAvatarClientDiagnostics {
  latencySec: number;
  bufferedSec: number;
  queueDepth: number;
  appendedChunks: number;
  droppedChunks: number;
  seekCount: number;
  resetCount: number;
  autoplayBlocked: boolean;
  transport: "ws" | "livekit";
  lastLivekitError?: string;
}

export interface LocAvatarStartConfig {
  language?: string;
  engine?: string;
  size?: string;
  systemPrompt?: string;
  historyLimit?: number;
}

export interface LocAvatarMediaMeta {
  seq: number;
  ts: number;
  stage?: string;
  turn?: number;
  isInit?: boolean;
  mime?: string;
  epoch?: number;
}

export interface LiveKitTokenGrant {
  url: string;
  room: string;
  token: string;
  identity: string;
  role: "publisher" | "subscriber";
  expiresAt: number;
}

export interface AvatarPasteBox {
  x: number;
  y: number;
  w: number;
  h: number;
  featherLeft?: number;
  featherRight?: number;
  featherTop?: number;
  featherBottom?: number;
}

export interface AvatarChunkOffset {
  id: string;
  endSample: number;
}

export interface AvatarVideoChunkMeta {
  runId: string;
  turnId: string;
  chunkIds: string[];
  chunkOffsets?: AvatarChunkOffset[];
  chunkSeq: number;
  fps: number;
  sampleRate: number;
  width: number;
  height: number;
  mime: "image/jpeg" | "image/webp" | "image/png";
  inferMs: number;
  rtf: number;
  backend: string;
  rms?: number;
  frameRms?: number[];
  pasteBox?: AvatarPasteBox | null;
  isFinal?: boolean;
  isTail?: boolean;
  payloadBytes?: number;
  firstAudioRecvTs?: number;
  lastAudioRecvTs?: number;
  gwFirstSendTs?: number;
  sliceReadyTs?: number;
  gpuStartTs?: number;
  gpuEndTs?: number;
  encodeMs?: number;
}

export interface AvatarIdleLoopMeta {
  avatarId: string;
  fps: number;
  width: number;
  height: number;
  mime: "image/jpeg" | "image/webp" | "image/png";
  pingPong: boolean;
  backend: string;
  pasteBox?: AvatarPasteBox | null;
}

export interface AvatarAudioInputMeta {
  run_id: string;
  turn_id: string;
  chunk_id: string;
  sample_rate: number;
  gw_send_ts?: number;
}

export interface AvatarServerInfo {
  connected: boolean;
  url: string;
  backend: string;
  modelType: AvatarModelType;
  gpu: string;
  fps: number;
  sliceFrames: number;
  sliceMs: number;
  benchmarkFps?: number;
  benchmarkRtf?: number;
  rttMs?: number;
  bindState?: "idle" | "binding" | "ready" | "error";
  boundAvatarId?: string;
  boundImageHash?: string;
  desiredAvatarId?: string;
  desiredImageHash?: string;
  avatarEpoch?: number;
  bindError?: string;
}

export interface UsageSummary {
  audio_duration_ms: number;
  video_duration_ms: number;
  web_search_count: number;
}

// Browser -> Gateway JSON messages
export type ClientControlMessage =
  | {
      type: "session.start";
      appMode?: AppMode;
      config: PersonaConfig;
      renderMode: RenderMode;
      avatarId: string;
      enableVideo?: boolean;
      viduConfig?: ViduSessionConfig;
      viduPcmMonitor?: boolean;
      customAvatarBase64?: string;
      locavatar?: LocAvatarStartConfig;
    }
  | { type: "session.stop" }
  | { type: "session.update"; config: Partial<PersonaConfig> }
  | { type: "media.output.configure"; deliveryLeadMs?: number; speed?: number; volumeDb?: number }
  | { type: "render.mode"; mode: RenderMode }
  | { type: "avatar.select"; avatarId: string; imageBase64?: string; modelType?: AvatarModelType }
  | { type: "avatar.retry_bind" }
  | { type: "avatar.connect"; url: string }
  | { type: "vidu.action"; text: string; priority?: "high" | "normal" }
  | { type: "vidu.action.cancel_queued" }
  | { type: "vidu.interrupt" }
  | { type: "vidu.stop"; reason?: string }
  | { type: "vidu.recheck"; liveId?: string }
  | { type: "mic.state"; enabled: boolean }
  | { type: "video.state"; source: VideoSource; enabled: boolean }
  | {
      type: "video.scene_meta";
      source: VideoSource;
      sceneVersion: number;
      frameHash: string;
      changed: boolean;
      keyFrame: boolean;
      refreshBurst?: boolean;
      captureSamples16k: number;
      ts: number;
    }
  | {
      type: "diagnostics.underrun";
      runId: string;
      active: boolean;
      durationMs?: number;
      queuedMs: number;
      ts: number;
    }
  | { type: "playback.chunk.completed"; runId: string; turnId: string; chunkId: string }
  | { type: "playback.completed"; runId: string; turnId: string }
  | { type: "playback.stopped"; runId: string; turnId: string; playedAudioMs: number }
  | { type: "playback.buffer"; runId: string; queuedMs: number; playing: boolean }
  | {
      type: "live.danmaku";
      user: string;
      content: string;
      danmakuType?: DanmakuType;
      gift?: string;
      count?: number;
      source?: string;
      interrupt?: boolean;
      replyNow?: boolean;
    }
  | { type: "live.danmaku.config"; autoReply: boolean }
  | { type: "live.idle_config"; idleChatterSec: number }
  | { type: "live.speak"; speech: string; interrupt?: boolean; eventId?: string }
  | { type: "live.instruct"; instructions: string; interrupt?: boolean; eventId?: string }
  | { type: "live.cancel"; runId?: string; eventId?: string }
  | { type: "locavatar.say"; text: string; interrupt?: boolean }
  | { type: "locavatar.cancel" }
  | { type: "locavatar.media.mode"; mode: "ws" | "livekit" }
  | { type: "diagnostics.locavatar"; stats: LocAvatarClientDiagnostics; ts?: number }
  | { type: "livekit.token.request"; role?: "publisher" | "subscriber"; room?: string }
  | { type: "test.mock_audio"; durationSec?: number }
  | { type: "ping"; ts: number };

// Gateway -> Browser JSON messages
export type ServerControlMessage =
  | {
      type: "gateway.hello";
      hasMossKey: boolean;
      hasViduKey?: boolean;
      defaultModel: string;
      defaultViduModel?: ViduModel;
      defaultVoice: string;
      defaultAvatar: string;
      avatarServer: AvatarServerInfo;
      viduStatus?: ViduSessionStatus;
      viduActions?: ViduActionQueueState;
      liveConfig?: { autoReply: boolean; webhookUrl: string; idleChatterSec?: number };
      liveStats?: LiveRoomStats;
      stageControl?: StageControlState;
      brainBackend?: BrainBackend;
      backends?: { oneToOne: BrainBackend; live: BrainBackend };
      hasLocAvatar?: boolean;
      transport?: TransportMode;
      hasLiveKit?: boolean;
      locAvatar?: LocAvatarSessionStatus;
    }
  | { type: "stage.control"; state: StageControlState }
  | { type: "locavatar.status"; status: LocAvatarSessionStatus }
  | { type: "locavatar.event"; stage: string; turn?: number; text?: string; message?: string; data?: Record<string, unknown> }
  | ({ type: "livekit.token" } & LiveKitTokenGrant)
  | { type: "avatar.status"; info: AvatarServerInfo }
  | { type: "vidu.status"; status: ViduSessionStatus }
  | { type: "vidu.actions"; state: ViduActionQueueState }
  | { type: "vidu.rtc"; liveId: string; model: string; rtc: ViduRtcCredentials }
  | { type: "moss.status"; state: "idle" | "connecting" | "ready" | "closing" | "error"; sessionId?: string; message?: string; outputSampleRate?: number; videoConfig?: { codec: string; fps: number; bitrate_kbps: number; keyframe_interval_ms: number; max_long_side: number } | null }
  | { type: "moss.media_output"; volumeDb: number; speed: number; deliveryLeadMs: number }
  | {
      type: "moss.standby";
      paused: boolean;
      reason: string;
      idleTimeoutS?: number;
      wakePolicy?: WakePolicyType;
      pausedMs?: number;
    }
  | { type: "moss.speech"; active: boolean }
  | { type: "input.completed"; turn?: string; outcome: "response" | "no_response"; runId?: string; itemId?: string }
  | { type: "transcript.input"; text: string; done: boolean; turn?: string; revised?: boolean }
  | { type: "transcript.output"; text: string; done: boolean; runId?: string; turnId?: string }
  | { type: "response.created"; runId: string; turnId: string; kind: "speech" | "backchannel"; clientEventId?: string }
  | { type: "response.cancelled"; clientEventId?: string }
  | { type: "response.started"; runId: string; turnId: string }
  | { type: "response.audio.done"; runId: string; turnId: string; totalChunks?: number; renderComplete?: boolean }
  | {
      type: "response.interrupt";
      runId: string;
      turnId: string;
      reason: string;
      sourceEvent?: "response.audio.stop" | "response.interrupted";
      serverTs: number;
    }
  | {
      type: "response.ended";
      runId: string;
      turnId: string;
      status: string;
      rawStatus?: string | null;
      itemId?: string;
    }
  | { type: "session.closed"; sessionId?: string; usage?: UsageSummary }
  | { type: "live.danmaku"; item: DanmakuEvent }
  | { type: "live.config"; autoReply: boolean; webhookUrl: string; idleChatterSec?: number }
  | { type: "live.stats"; stats: LiveRoomStats }
  | {
      type: "telemetry";
      data: {
        mossRttMs?: number;
        avatarRttMs?: number;
        avatarInferMs?: number;
        avatarRtf?: number;
        avatarFps?: number;
        interruptFlushMs?: number;
        chunkGapMs?: number;
        payloadKb?: number;
        encodeMs?: number;
        isTail?: boolean;
        activeTurnMode?: "avatar-gpu" | "avatar-mock" | "vidu-rtc" | "voice-fallback" | "voice-direct";
        activeTurnGpuChunks?: number;
        activeTurnFallbackReason?: string;
        activeTurnFallbackAtTs?: number;
      };
    }
  | { type: "log"; level: "info" | "warn" | "error"; source: "gateway" | "moss" | "avatar"; message: string; ts: number }
  | { type: "pong"; ts: number; serverTs: number };

// ---- Binary Codec Helpers (works in both Browser ArrayBuffer & Node Buffer/Uint8Array) ----

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function encodeDirectAudioPacket(meta: DirectAudioMeta, pcm: Uint8Array): Uint8Array {
  const metaBytes = textEncoder.encode(JSON.stringify(meta));
  const out = new Uint8Array(1 + 4 + metaBytes.byteLength + pcm.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  out[0] = BIN_TAG.DIRECT_AUDIO_CHUNK;
  view.setUint32(1, metaBytes.byteLength, true);
  out.set(metaBytes, 5);
  out.set(pcm, 5 + metaBytes.byteLength);
  return out;
}

export function decodeDirectAudioPacket(buf: Uint8Array): { meta: DirectAudioMeta; pcm: Uint8Array } {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const metaLen = view.getUint32(1, true);
  const meta = JSON.parse(textDecoder.decode(buf.subarray(5, 5 + metaLen))) as DirectAudioMeta;
  const pcm = buf.subarray(5 + metaLen);
  return { meta, pcm };
}

export function encodeAvatarAudioInput(meta: AvatarAudioInputMeta, pcm: Uint8Array): Uint8Array {
  const metaBytes = textEncoder.encode(JSON.stringify(meta));
  const out = new Uint8Array(1 + 4 + metaBytes.byteLength + pcm.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  out[0] = BIN_TAG.AVATAR_AUDIO_INPUT;
  view.setUint32(1, metaBytes.byteLength, true);
  out.set(metaBytes, 5);
  out.set(pcm, 5 + metaBytes.byteLength);
  return out;
}

export function decodeAvatarAudioInput(buf: Uint8Array): { meta: AvatarAudioInputMeta; pcm: Uint8Array } {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const metaLen = view.getUint32(1, true);
  const meta = JSON.parse(textDecoder.decode(buf.subarray(5, 5 + metaLen))) as AvatarAudioInputMeta;
  const pcm = buf.subarray(5 + metaLen);
  return { meta, pcm };
}

export function encodeAvatarVideoChunk(
  meta: AvatarVideoChunkMeta,
  pcm: Uint8Array,
  frames: Uint8Array[]
): Uint8Array {
  const metaBytes = textEncoder.encode(JSON.stringify(meta));
  let framesTotal = 0;
  for (const f of frames) framesTotal += 4 + f.byteLength;
  const totalLen = 1 + 4 + metaBytes.byteLength + 4 + pcm.byteLength + 2 + framesTotal;
  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  let offset = 0;
  out[offset++] = BIN_TAG.AVATAR_VIDEO_CHUNK;
  view.setUint32(offset, metaBytes.byteLength, true);
  offset += 4;
  out.set(metaBytes, offset);
  offset += metaBytes.byteLength;
  view.setUint32(offset, pcm.byteLength, true);
  offset += 4;
  out.set(pcm, offset);
  offset += pcm.byteLength;
  view.setUint16(offset, frames.length, true);
  offset += 2;
  for (const f of frames) {
    view.setUint32(offset, f.byteLength, true);
    offset += 4;
    out.set(f, offset);
    offset += f.byteLength;
  }
  return out;
}

export function decodeAvatarVideoChunk(buf: Uint8Array): {
  meta: AvatarVideoChunkMeta;
  pcm: Uint8Array;
  frames: Uint8Array[];
} {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let offset = 1;
  const metaLen = view.getUint32(offset, true);
  offset += 4;
  const meta = JSON.parse(textDecoder.decode(buf.subarray(offset, offset + metaLen))) as AvatarVideoChunkMeta;
  offset += metaLen;
  const audioLen = view.getUint32(offset, true);
  offset += 4;
  const pcm = buf.subarray(offset, offset + audioLen);
  offset += audioLen;
  const frameCount = view.getUint16(offset, true);
  offset += 2;
  const frames: Uint8Array[] = [];
  for (let i = 0; i < frameCount; i++) {
    const flen = view.getUint32(offset, true);
    offset += 4;
    frames.push(buf.subarray(offset, offset + flen));
    offset += flen;
  }
  return { meta, pcm, frames };
}

export function encodeAvatarIdleLoop(meta: AvatarIdleLoopMeta, frames: Uint8Array[]): Uint8Array {
  const metaBytes = textEncoder.encode(JSON.stringify(meta));
  let framesTotal = 0;
  for (const f of frames) framesTotal += 4 + f.byteLength;
  const totalLen = 1 + 4 + metaBytes.byteLength + 2 + framesTotal;
  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  let offset = 0;
  out[offset++] = BIN_TAG.AVATAR_IDLE_LOOP;
  view.setUint32(offset, metaBytes.byteLength, true);
  offset += 4;
  out.set(metaBytes, offset);
  offset += metaBytes.byteLength;
  view.setUint16(offset, frames.length, true);
  offset += 2;
  for (const f of frames) {
    view.setUint32(offset, f.byteLength, true);
    offset += 4;
    out.set(f, offset);
    offset += f.byteLength;
  }
  return out;
}

export function decodeAvatarIdleLoop(buf: Uint8Array): {
  meta: AvatarIdleLoopMeta;
  frames: Uint8Array[];
} {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let offset = 1;
  const metaLen = view.getUint32(offset, true);
  offset += 4;
  const meta = JSON.parse(textDecoder.decode(buf.subarray(offset, offset + metaLen))) as AvatarIdleLoopMeta;
  offset += metaLen;
  const frameCount = view.getUint16(offset, true);
  offset += 2;
  const frames: Uint8Array[] = [];
  for (let i = 0; i < frameCount; i++) {
    const flen = view.getUint32(offset, true);
    offset += 4;
    frames.push(buf.subarray(offset, offset + flen));
    offset += flen;
  }
  return { meta, frames };
}

export function encodeLocAvatarMediaPacket(meta: LocAvatarMediaMeta, payload: Uint8Array): Uint8Array {
  const metaBytes = textEncoder.encode(JSON.stringify(meta));
  const out = new Uint8Array(1 + 4 + metaBytes.byteLength + payload.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  out[0] = BIN_TAG.LOCAVATAR_MEDIA;
  view.setUint32(1, metaBytes.byteLength, true);
  out.set(metaBytes, 5);
  out.set(payload, 5 + metaBytes.byteLength);
  return out;
}

export function decodeLocAvatarMediaPacket(buf: Uint8Array): { meta: LocAvatarMediaMeta; payload: Uint8Array } {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const metaLen = view.getUint32(1, true);
  const meta = JSON.parse(textDecoder.decode(buf.subarray(5, 5 + metaLen))) as LocAvatarMediaMeta;
  const payload = buf.subarray(5 + metaLen);
  return { meta, payload };
}

export function peekPacketMeta<T>(buf: Uint8Array): T {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const metaLen = view.getUint32(1, true);
  return JSON.parse(textDecoder.decode(buf.subarray(5, 5 + metaLen))) as T;
}
