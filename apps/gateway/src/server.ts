import { execFileSync } from "node:child_process";
import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { HttpsProxyAgent } from "https-proxy-agent";
import { WebSocketServer, WebSocket } from "ws";
import {
  BIN_TAG,
  encodeDirectAudioPacket,
  encodeLocAvatarMediaPacket,
  type AvatarVideoChunkMeta,
  type BrainBackend,
  type ClientControlMessage,
  type DanmakuEvent,
  type DanmakuType,
  type LiveRoomStats,
  type LocAvatarClientDiagnostics,
  type LocAvatarSessionStatus,
  type RenderMode,
  type ServerControlMessage,
  type StageControlState,
  type TransportMode,
  type ViduActionQueueState,
  type ViduModel,
  type ViduSessionStatus,
} from "@momo/protocol";
import { MossLiveClient, type MossAudioChunkEvent, type MossProtocolTrace } from "./mossClient.js";
import { AvatarServerClient } from "./avatarClient.js";
import { ViduApiClient, ViduRealtimeSession } from "./viduClient.js";
import { LocAvatarHub, type LocAvatarDialogue, type LocAvatarSessionClosedEvent } from "./locAvatarClient.js";
import { createLiveKitToken } from "./livekitToken.js";
import { generateTestTonePcm16, pcm16DurationMs, resamplePcm16Mono } from "./audioResampler.js";
import { createDycastDeliveryFilter } from "./dycastDelivery.js";
import { GatewayAuth, rejectUpgrade } from "./http/auth.js";
import { createMetricsStore } from "./http/metrics.js";
import { composeLiveLine, isLiveLlmConfigured } from "./live/liveLlmComposer.js";
import { LocAvatarSayQueue, type SayPriority } from "./live/locAvatarSayQueue.js";
import {
  IDLE_WARMUP_DIRECTIVES,
  LOCAVATAR_IDLE_LINES,
  PendingDanmakuQueue,
  createDanmakuNormalizer,
  formatDanmakuLine,
  formatDanmakuSpeech,
  inferViduActionFromDanmaku,
  inferViduActionFromText,
  pickDanmakuDirective,
  pickDanmakuSayPriority,
} from "./live/danmaku.js";
import { LocAvatarBindingRegistry } from "./session/locAvatarBinding.js";
import { handleLocAvatarRoute } from "./routes/locavatar.js";
import { handleLiveRoute } from "./routes/live.js";
import {
  LocalRtmpRelay,
  composeRtmpUrl,
  detectFfmpegCapabilities,
  isValidRtmpUrl,
  maskRtmpUrl,
  probeRtmpEndpoint,
} from "./rtmpRelay.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const ASSETS_DIR = path.join(REPO_ROOT, "assets");

dotenv.config({ path: path.join(REPO_ROOT, ".env") });

const PORT = Number(process.env.GATEWAY_PORT || 8787);
const MOSS_API_KEY = process.env.MOSS_API_KEY || "";
const MOSS_WS_URL = process.env.MOSS_WS_URL || "wss://api.mosi.cn/v1/realtime";
const DEFAULT_MODEL = process.env.MOSS_MODEL || "moss-live-1.1";
const DEFAULT_VOICE = process.env.MOSS_VOICE_NAME || "6c3152b1-1d4f-4e49-ade3-09f447712fec";
const DEFAULT_AVATAR = process.env.AVATAR_DEFAULT_IMAGE || "avatar-streamer-host.png";
const AVATAR_WS_URL = process.env.AVATAR_WS_URL || "ws://127.0.0.1:8790/ws";
const VIDU_API_KEY = process.env.VIDU_API_KEY || "";
const VIDU_API_HOST = process.env.VIDU_API_HOST || "api.vidu.cn";
const MOSS_API_BASE = process.env.MOSS_API_BASE || "https://api.mosi.cn";
const DEFAULT_VIDU_MODEL: ViduModel = process.env.VIDU_MODEL === "vidu-s3" ? "vidu-s3" : "vidu-s2";
// Brain backend & transport selection (LocAvatar kernel + optional LiveKit SFU)
function normalizeBrainBackend(raw: string | undefined): BrainBackend {
  return raw === "locavatar" ? "locavatar" : "moss";
}
const BRAIN_BACKEND_DEFAULT: BrainBackend = normalizeBrainBackend(process.env.BRAIN_BACKEND);
// P1-1: per-mode backend selection; legacy BRAIN_BACKEND is the fallback for both modes.
const BRAIN_BACKEND_1V1: BrainBackend = process.env.BRAIN_BACKEND_1V1
  ? normalizeBrainBackend(process.env.BRAIN_BACKEND_1V1)
  : BRAIN_BACKEND_DEFAULT;
const BRAIN_BACKEND_LIVE: BrainBackend = process.env.BRAIN_BACKEND_LIVE
  ? normalizeBrainBackend(process.env.BRAIN_BACKEND_LIVE)
  : BRAIN_BACKEND_DEFAULT;
function resolveBackendForMode(mode: "1v1" | "live"): BrainBackend {
  return mode === "live" ? BRAIN_BACKEND_LIVE : BRAIN_BACKEND_1V1;
}
const HAS_LOCAVATAR = BRAIN_BACKEND_1V1 === "locavatar" || BRAIN_BACKEND_LIVE === "locavatar";
const TRANSPORT: TransportMode = process.env.TRANSPORT === "livekit" ? "livekit" : "ws";
const MOMO_API_TOKEN = (process.env.MOMO_API_TOKEN || "").trim();
const MOMO_ALLOWED_ORIGINS = process.env.MOMO_ALLOWED_ORIGINS || "";
const LIVE_RTMP_ALLOW_HOSTS = (process.env.LIVE_RTMP_ALLOW_HOSTS || "")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
const LOCAVATAR_BRIDGE_URL = process.env.LOCAVATAR_BRIDGE_URL || "http://127.0.0.1:8894";
const LOCAVATAR_BRIDGE_TOKEN = process.env.LOCAVATAR_BRIDGE_TOKEN || "";
const LOCAVATAR_LANGUAGE = process.env.LOCAVATAR_LANGUAGE || "zh";
const LOCAVATAR_ENGINE = process.env.LOCAVATAR_ENGINE || "vidu";
const LOCAVATAR_SIZE = process.env.LOCAVATAR_SIZE || "";
const LOCAVATAR_LLM_ENDPOINT = process.env.LOCAVATAR_LLM_ENDPOINT || "";
const LOCAVATAR_LLM_MODEL = process.env.LOCAVATAR_LLM_MODEL || "";
const LOCAVATAR_LLM_API_KEY = process.env.LOCAVATAR_LLM_API_KEY || "";
const LOCAVATAR_MIC_RATE = Number(process.env.LOCAVATAR_MIC_RATE || 16000);
const LOCAVATAR_SUBSCRIBER_GRACE_MS = Number(process.env.LOCAVATAR_SUBSCRIBER_GRACE_MS || 8000);
// P2 cost guardrail: estimated GPU rental price per hour (CNY) and long-session warning interval.
const LOCAVATAR_GPU_HOURLY_COST_CNY = Number(process.env.LOCAVATAR_GPU_HOURLY_COST_CNY || 0);
const LOCAVATAR_GPU_COST_WARN_MINUTES = Number(process.env.LOCAVATAR_GPU_COST_WARN_MINUTES || 60);
const LOCAVATAR_LIVE_USE_LLM = !/^(0|false|off|no)$/i.test((process.env.LOCAVATAR_LIVE_USE_LLM || "true").trim());
const LOCAVATAR_BACKPRESSURE_BYTES = 512 * 1024;
const LOCAVATAR_BACKPRESSURE_WINDOW_MS = 5000;
const LOCAVATAR_BACKPRESSURE_CLOSE_THRESHOLD = 5;
const LOCAVATAR_LLM_CONFIG = {
  endpoint: LOCAVATAR_LLM_ENDPOINT,
  model: LOCAVATAR_LLM_MODEL,
  apiKey: LOCAVATAR_LLM_API_KEY || undefined,
  timeoutMs: 1500,
};
const LIVEKIT_TOKEN_TTL_SEC = 600;
const LIVEKIT_URL = process.env.LIVEKIT_URL || "";
const LIVEKIT_API_KEY = process.env.LIVEKIT_API_KEY || "";
const LIVEKIT_API_SECRET = process.env.LIVEKIT_API_SECRET || "";
const LIVEKIT_ROOM = process.env.LIVEKIT_ROOM || "momo";
const HAS_LIVEKIT = Boolean(LIVEKIT_URL && LIVEKIT_API_KEY && LIVEKIT_API_SECRET);
const GPU_UPLOAD_COMPRESS_THRESHOLD = 280 * 1024; // Compress >280KB PNG to JPEG q92 for fast SSH upload
const LIVE_WEBHOOK_URL = `http://127.0.0.1:${PORT}/api/danmaku`;
const ENV_LIVE_RTMP_URL = composeRtmpUrl(
  process.env.LIVE_RTMP_URL || process.env.LIVE_RTMP_SERVER || "",
  process.env.LIVE_RTMP_URL ? "" : process.env.LIVE_RTMP_KEY || ""
);
const localRtmpRelay = new LocalRtmpRelay();
const gatewayAuth = new GatewayAuth({
  apiToken: MOMO_API_TOKEN,
  allowedOrigins: MOMO_ALLOWED_ORIGINS ? MOMO_ALLOWED_ORIGINS.split(",") : undefined,
  logger: (level, message) => {
    if (level === "warn") console.warn(`[gateway] ${message}`);
    else if (level === "error") console.error(`[gateway] ${message}`);
    else console.log(`[gateway] ${message}`);
  },
});
const metrics = createMetricsStore();

const stageControlState: StageControlState = {
  fit: "9x16",
  showAiLabel: true,
  showHud: false,
  commandSeq: 0,
};

function updateStageControl(patch: Partial<StageControlState>): StageControlState {
  if (patch.fit === "9x16" || patch.fit === "fill") stageControlState.fit = patch.fit;
  if (typeof patch.showAiLabel === "boolean") stageControlState.showAiLabel = patch.showAiLabel;
  if (typeof patch.showHud === "boolean") stageControlState.showHud = patch.showHud;
  if (typeof patch.presenting === "boolean") stageControlState.presenting = patch.presenting;
  if (patch.lastCommand) stageControlState.lastCommand = patch.lastCommand;
  stageControlState.commandSeq += 1;
  broadcastJson({ type: "stage.control", state: { ...stageControlState } });
  return { ...stageControlState };
}

function resolveRequestedRtmpUrl(input?: {
  url?: string;
  server?: string;
  key?: string;
  useEnv?: boolean;
}): string {
  if (input?.useEnv) return ENV_LIVE_RTMP_URL;
  const direct = composeRtmpUrl(input?.url || input?.server, input?.key);
  if (direct) return direct;
  return "";
}

/** RTMP host whitelist: env LIVE_RTMP_* target is always allowed; others need LIVE_RTMP_ALLOW_HOSTS. */
function isRtmpHostAllowed(targetUrl: string): { ok: boolean; reason?: string } {
  if (!targetUrl) return { ok: true };
  if (ENV_LIVE_RTMP_URL && targetUrl === ENV_LIVE_RTMP_URL) return { ok: true };
  let host = "";
  try {
    host = new URL(targetUrl).hostname.toLowerCase();
  } catch {
    return { ok: false, reason: "invalid rtmp url" };
  }
  if (LIVE_RTMP_ALLOW_HOSTS.length === 0) {
    return {
      ok: false,
      reason: "LIVE_RTMP_ALLOW_HOSTS not configured: only the env LIVE_RTMP_* target is allowed",
    };
  }
  const allowed = LIVE_RTMP_ALLOW_HOSTS.some((entry) => {
    if (entry === "*") return true;
    if (entry.startsWith("*.")) return host.endsWith(entry.slice(1));
    return host === entry;
  });
  return allowed ? { ok: true } : { ok: false, reason: `rtmp host "${host}" is not in LIVE_RTMP_ALLOW_HOSTS` };
}

const normalizeExternalDanmakuItem = createDanmakuNormalizer();

export interface CuratedMossVoice {
  id: string;
  name: string;
  label: string;
  gender: "female" | "male";
  category: string;
  style: string;
  previewUrl?: string;
  custom?: boolean;
}

const CURATED_MOSS_VOICES: CuratedMossVoice[] = [
  {
    id: "6c3152b1-1d4f-4e49-ade3-09f447712fec",
    name: "暖暖",
    label: "暖暖 · 温柔甜美女声（默认）",
    gender: "female",
    category: "甜美陪伴",
    style: "官方默认甜美女声，亲切自然",
  },
  {
    id: "719d32a6-4003-5f4a-9971-b15a0b38c614",
    name: "微醺女声",
    label: "微醺女声 · 性感慵懒 / 深夜情感",
    gender: "female",
    category: "性感情感",
    style: "微醺磁感、低柔撩人，适合深夜情感女主播",
  },
  {
    id: "e75e576b-82b6-57f0-b7bc-63e712d7b22c",
    name: "慵懒沙哑女声",
    label: "慵懒沙哑 · 成熟御姐 / 情感夜话",
    gender: "female",
    category: "性感情感",
    style: "慵懒略带沙哑的磁性御姐音，情绪张力强",
  },
  {
    id: "4a11305c-8671-51d8-8732-3d012954cd75",
    name: "微喘气声女声",
    label: "微喘气声 · 魅惑近耳 / 亲密陪伴",
    gender: "female",
    category: "性感情感",
    style: "细腻气声、贴耳亲密感，适合情感连麦与深夜陪伴",
  },
  {
    id: "d5221170-3fb2-59f8-9c62-7ed0a8d09704",
    name: "清澈甜美",
    label: "清澈甜美 · 元气甜妹 / 直播互动",
    gender: "female",
    category: "元气直播",
    style: "清亮甜美有感染力，适合热闹互动直播间",
  },
  {
    id: "8575ff0d-772b-50f9-aa68-9a53b83dbc05",
    name: "台湾女声",
    label: "台湾女声 · 软糯嗲甜 / 温柔女友",
    gender: "female",
    category: "甜美陪伴",
    style: "软萌温柔台湾腔，1V1 女友陪伴感拉满",
  },
  {
    id: "dd6adbf2-bf8e-5f5f-b0d9-de4c2d61f57c",
    name: "港剧女主阿珠",
    label: "港风御姐 · 爽朗飒气 / 都市主播",
    gender: "female",
    category: "知性御姐",
    style: "港风干练大女主气质，带一点飒爽幽默",
  },
  {
    id: "ca35a4b6-c27b-5a78-93ad-8e257a32d80e",
    name: "新闻女声",
    label: "知性播音 · 品牌发布 / 专业坐播",
    gender: "female",
    category: "知性御姐",
    style: "清晰端庄专业播音质感，适合品牌专场演示",
  },
  {
    id: "4425082d-d1f4-58f6-881b-47dd3a1c3018",
    name: "子琪",
    label: "子琪 · 知性温和 / 舒缓电台",
    gender: "female",
    category: "知性御姐",
    style: "温和知性、节奏松弛，适合坐播聊天与讲题",
  },
  {
    id: "cdc599d0-8e9b-5e10-9dfd-678203484bb9",
    name: "小满",
    label: "小满 · 活泼亲切 / 青春主播",
    gender: "female",
    category: "元气直播",
    style: "轻快活泼、自然亲切，适合游戏/互动直播",
  },
  {
    id: "94aa4989-c7e9-5007-ae42-ab401823e6c9",
    name: "周周",
    label: "周周 · 自然日常 / 邻家女孩",
    gender: "female",
    category: "甜美陪伴",
    style: "自然松弛的日常聊天女声，耐听不累耳",
  },
  {
    id: "109059a8-ab9b-561b-a297-0c7327b8059b",
    name: "古风女生余姚",
    label: "余姚 · 温婉柔美 / 古风才女",
    gender: "female",
    category: "特色女声",
    style: "温婉细腻带书卷气，适合国风与故事电台",
  },
  {
    id: "6cc93520-3207-4f7a-bca9-2d560b9c306b",
    name: "沐沐",
    label: "沐沐 · 阳光男声（官方）",
    gender: "male",
    category: "男声",
    style: "官方标准男声，清晰阳光",
  },
];
const customDesignedVoices: CuratedMossVoice[] = [];

function mossApiRequestJson<T>(
  method: "GET" | "POST",
  apiPath: string,
  body?: Record<string, any>,
  timeoutMs = 35000
): Promise<T> {
  return new Promise((resolve, reject) => {
    const fullUrl = new URL(apiPath, MOSS_API_BASE);
    const isHttps = fullUrl.protocol === "https:";
    const isLoopback = fullUrl.hostname === "127.0.0.1" || fullUrl.hostname === "localhost";
    const proxyUrl = !isLoopback ? process.env.HTTPS_PROXY || process.env.https_proxy : undefined;
    const agent = isHttps && proxyUrl ? new HttpsProxyAgent(proxyUrl) : undefined;
    const payload = body !== undefined ? JSON.stringify(body) : undefined;

    const req = (isHttps ? https : http).request(
      fullUrl,
      {
        method,
        agent,
        timeout: timeoutMs,
        headers: {
          Authorization: `Bearer ${MOSS_API_KEY}`,
          ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const code = res.statusCode || 0;
          if (code < 200 || code >= 300) {
            reject(new Error(`MOSS API ${method} ${apiPath} HTTP ${code}: ${text.slice(0, 260)}`));
            return;
          }
          try {
            resolve((text ? JSON.parse(text) : {}) as T);
          } catch (err) {
            reject(new Error(`MOSS API JSON parse failed: ${String(err)}`));
          }
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error(`MOSS API timeout (${timeoutMs}ms)`)));
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const viduApi = new ViduApiClient({
  apiKey: VIDU_API_KEY,
  host: VIDU_API_HOST,
  httpBaseUrl: process.env.VIDU_HTTP_BASE || undefined,
  wsBaseUrl: process.env.VIDU_WS_BASE || undefined,
});

interface AvatarProfileMeta {
  label: string;
  subtitle: string;
  personaKey?: string;
  order: number;
}

const AVATAR_PROFILES: Record<string, AvatarProfileMeta> = {
  "avatar-streamer-host.png": {
    label: "坐播主播",
    subtitle: "烟灰缎面坐播 · 苏晚",
    personaKey: "streamer",
    order: 1,
  },
  "avatar-simli-portrait.png": {
    label: "一字肩",
    subtitle: "温柔陪伴女友 · 小安",
    personaKey: "girlfriend",
    order: 2,
  },
  "avatar-portrait-safe.png": {
    label: "米白针织",
    subtitle: "安静陪写代码 · 林夕",
    personaKey: "coder",
    order: 3,
  },
};

function listAvatarFiles(): string[] {
  if (!fs.existsSync(ASSETS_DIR)) return [];
  return fs
    .readdirSync(ASSETS_DIR)
    .filter((f) => /\.(png|jpe?g|webp)$/i.test(f) && !/-test-/i.test(f))
    .sort((a, b) => {
      const oa = AVATAR_PROFILES[a]?.order ?? 99;
      const ob = AVATAR_PROFILES[b]?.order ?? 99;
      return oa !== ob ? oa - ob : a.localeCompare(b);
    });
}

function getAvatarLabel(filename: string): { label: string; subtitle: string; personaKey?: string } {
  const known = AVATAR_PROFILES[filename];
  if (known) return { label: known.label, subtitle: known.subtitle, personaKey: known.personaKey };
  const stem = filename.replace(/\.[^.]+$/, "").replace(/^avatar[-_]?/i, "");
  return { label: stem || filename, subtitle: "自定义角色" };
}

function compressBufferForGpu(buf: Buffer, label: string): Buffer {
  if (buf.byteLength <= GPU_UPLOAD_COMPRESS_THRESHOLD) return buf;
  // Detect PNG header (89 50 4E 47) so both built-in files and user-uploaded PNGs compress ~10x
  const isPng = buf.byteLength >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  if (!isPng) return buf;
  const stamp = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const tmpIn = path.join(os.tmpdir(), `momo-gpu-in-${stamp}.png`);
  const tmpOut = path.join(os.tmpdir(), `momo-gpu-out-${stamp}.jpg`);
  try {
    fs.writeFileSync(tmpIn, buf);
    execFileSync("sips", ["-s", "format", "jpeg", "-s", "formatOptions", "92", tmpIn, "--out", tmpOut], {
      stdio: "ignore",
      timeout: 5000,
    });
    if (fs.existsSync(tmpOut)) {
      const jpg = fs.readFileSync(tmpOut);
      if (jpg.byteLength > 1024 && jpg.byteLength < buf.byteLength) {
        console.log(
          `[gateway] Compressed GPU portrait upload ${label}: ${Math.round(buf.byteLength / 1024)}KB -> ${Math.round(jpg.byteLength / 1024)}KB JPEG`
        );
        return jpg;
      }
    }
  } catch {
    // Non-macOS or sips unavailable; keep original bytes
  } finally {
    try {
      if (fs.existsSync(tmpIn)) fs.unlinkSync(tmpIn);
      if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
    } catch {
      // ignore
    }
  }
  return buf;
}

function compressBase64ForGpu(imageBase64: string, label: string): string {
  const raw = Buffer.from(imageBase64, "base64");
  const compressed = compressBufferForGpu(raw, label);
  return compressed === raw ? imageBase64 : compressed.toString("base64");
}

// Cache compressed GPU-upload base64 per file mtime so default 1.5–1.9MB PNG uploads as ~150KB JPEG
const gpuAvatarB64Cache = new Map<string, { mtimeMs: number; b64: string; bytes: number }>();

function readAssetBase64ForGpu(filename: string): string | null {
  const safeName = path.basename(filename);
  const full = path.join(ASSETS_DIR, safeName);
  if (!fs.existsSync(full)) return null;
  const stat = fs.statSync(full);
  const cached = gpuAvatarB64Cache.get(safeName);
  if (cached && cached.mtimeMs === stat.mtimeMs) {
    return cached.b64;
  }
  const buf = compressBufferForGpu(fs.readFileSync(full), safeName);
  const b64 = buf.toString("base64");
  gpuAvatarB64Cache.set(safeName, { mtimeMs: stat.mtimeMs, b64, bytes: buf.byteLength });
  return b64;
}

function guessMime(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".webp") return "image/webp";
  if (ext === ".mp4") return "video/mp4";
  if (ext === ".webm") return "video/webm";
  return "image/jpeg";
}

function findIdleVideoForAvatar(avatarId: string): string | null {
  if (!fs.existsSync(ASSETS_DIR)) return null;
  const files = fs.readdirSync(ASSETS_DIR).filter((f) => /\.(mp4|webm)$/i.test(f));
  if (files.length === 0) return null;
  const stem = avatarId.replace(/\.[^.]+$/, "").toLowerCase();
  // Only bind an idle video that explicitly belongs to this character (avoid showing another character's video!)
  if (stem.includes("simli")) {
    const match = files.find((f) => f.toLowerCase().includes("simli"));
    if (match) return `/assets/${encodeURIComponent(match)}`;
  }
  const token = stem.replace(/^avatar[-_]?/, "");
  if (token) {
    const match = files.find((f) => f.toLowerCase().includes(token));
    if (match) return `/assets/${encodeURIComponent(match)}`;
  }
  return null;
}

// Persistent avatar server client shared by gateway
const avatarClient = new AvatarServerClient(AVATAR_WS_URL);
let cachedIdleLoopPacket: Uint8Array | null = null;
const connectedClients = new Set<WebSocket>();
let wsIdSeq = 0;
const activeMossSessions = new Map<WebSocket, MossLiveClient>();
const activeLiveMossSessions = new Set<MossLiveClient>();
const activeViduSessions = new Map<WebSocket, ViduRealtimeSession>();
const unconfirmedViduSessions = new Map<string, ViduRealtimeSession>();
let lastViduStatus: ViduSessionStatus = { phase: "idle" };
let lastBroadcastViduStatusKey = "";
const recentMossTraces: MossProtocolTrace[] = [];

// LocAvatar single-instance GPU session owner (fan-out to all browser subscribers)
const locAvatarHub = new LocAvatarHub({
  bridgeUrl: LOCAVATAR_BRIDGE_URL,
  token: LOCAVATAR_BRIDGE_TOKEN || undefined,
  language: LOCAVATAR_LANGUAGE,
  engine: LOCAVATAR_ENGINE,
  size: LOCAVATAR_SIZE || undefined,
  llmEndpoint: LOCAVATAR_LLM_ENDPOINT || undefined,
  llmModel: LOCAVATAR_LLM_MODEL || undefined,
  llmApiKey: LOCAVATAR_LLM_API_KEY || undefined,
  sampleRate: Number.isFinite(LOCAVATAR_MIC_RATE) && LOCAVATAR_MIC_RATE >= 8000 ? LOCAVATAR_MIC_RATE : 16000,
  subscriberGraceMs: Number.isFinite(LOCAVATAR_SUBSCRIBER_GRACE_MS) ? LOCAVATAR_SUBSCRIBER_GRACE_MS : 8000,
  hourlyCostCny: Number.isFinite(LOCAVATAR_GPU_HOURLY_COST_CNY) ? LOCAVATAR_GPU_HOURLY_COST_CNY : 0,
  costWarnMinutes: Number.isFinite(LOCAVATAR_GPU_COST_WARN_MINUTES) ? LOCAVATAR_GPU_COST_WARN_MINUTES : 60,
});
const locAvatarLiveSubscribers = new Set<number>();
const locAvatarBindings = new LocAvatarBindingRegistry();
let lastLocAvatarStatus: LocAvatarSessionStatus = locAvatarHub.getStatus();
let locAvatarLiveSystemPrompt = "";
let lastLocAvatarClientStats: (LocAvatarClientDiagnostics & { wsId?: string; ts?: number }) | null = null;
const locAvatarClientTransportByWs = new Map<string, string>();
const locAvatarClientLastLkErrorByWs = new Map<string, string>();
const locAvatarLiveSayQueue = new LocAvatarSayQueue({
  send: (text, interrupt) => locAvatarHub.say(text, interrupt),
  onDrop: (item, reason) => {
    console.warn(`[gateway] locavatar say dropped (${reason}, ${item.priority}): ${item.text.slice(0, 40)}`);
  },
});

function refreshMetricsGauges(): void {
  const status = locAvatarHub.getStatus();
  metrics.setGauge("subscribers", locAvatarHub.subscriberCount);
  metrics.setGauge("live_subscribers", locAvatarLiveSubscribers.size);
  metrics.setGauge("say_queue_depth", locAvatarLiveSayQueue.depth);
  metrics.setGauge("say_dropped", locAvatarLiveSayQueue.droppedCount);
  metrics.setGauge("bridge_say_dropped", status.sayDropped ?? 0);
  metrics.setGauge("bridge_reconnects", status.reconnects ?? 0);
  metrics.setGauge("rtmp_active", status.rtmpActive ? 1 : 0);
  metrics.setGauge("rtmp_dropped", status.rtmpDropped ?? 0);
  metrics.setGauge("rtmp_restarts", status.rtmpRestarts ?? 0);
  // P2: GPU session uptime/cost guardrail + optional bridge GPU telemetry (patch 0006+).
  const session = locAvatarHub.getSessionStats();
  metrics.setGauge("session_open", session.sessionOpen ? 1 : 0);
  metrics.setGauge("session_duration_ms", session.currentDurationMs);
  metrics.setGauge("session_last_ms", session.lastSessionMs);
  metrics.setGauge("session_closes", session.sessionCloses);
  metrics.setGauge("session_seconds_accum", session.sessionSecondsTotal);
  metrics.setGauge("session_cost_cny_current", (session.currentDurationMs / 3_600_000) * session.hourlyCostCny);
  metrics.setGauge("session_cost_cny_accum", session.sessionCostCnyTotal);
  metrics.setGauge("session_hourly_cost_cny", session.hourlyCostCny);
  if (typeof status.gpuMemoryUsedMb === "number") metrics.setGauge("gpu_memory_used_mb", status.gpuMemoryUsedMb);
  if (typeof status.gpuMemoryTotalMb === "number") metrics.setGauge("gpu_memory_total_mb", status.gpuMemoryTotalMb);
  if (typeof status.gpuFps === "number") metrics.setGauge("gpu_fps", status.gpuFps);
  metrics.setLabel("locavatar_phase", status.phase);
}

function detachLocAvatarByWsId(wsId: string, reason: string): boolean {
  return Boolean(locAvatarBindings.detachWs(wsId, reason));
}

function broadcastLocAvatarStatus(status?: LocAvatarSessionStatus): void {
  lastLocAvatarStatus = status ?? locAvatarHub.getStatus();
  refreshMetricsGauges();
  broadcastJson({ type: "locavatar.status", status: lastLocAvatarStatus });
}

locAvatarHub.on("status", () => {
  broadcastLocAvatarStatus();
});

locAvatarHub.on("first_media", (ms: number) => {
  metrics.setGauge("init_to_first_media_ms", ms);
});

locAvatarHub.on("conflict", () => {
  metrics.inc("bridge_conflicts");
  console.warn("[gateway] locavatar bridge conflict (409): GPU 会话被其他进程占用");
});

locAvatarHub.on("session_closed", (evt: LocAvatarSessionClosedEvent) => {
  const minutes = (evt.durationMs / 60_000).toFixed(1);
  const cost = evt.hourlyCostCny > 0 ? `，估算成本 ¥${evt.costCny.toFixed(2)}` : "";
  if (evt.durationMs >= LOCAVATAR_GPU_COST_WARN_MINUTES * 60_000) {
    console.warn(`[gateway] locavatar GPU 会话时长告警: ${minutes} 分钟${cost} (${evt.reason})`);
  } else {
    console.log(`[gateway] locavatar GPU 会话结束: ${minutes} 分钟${cost} (${evt.reason})`);
  }
});

locAvatarHub.on("closed", () => {
  const affected = locAvatarBindings.detachAll("hub_closed");
  locAvatarLiveSubscribers.clear();
  locAvatarLiveSayQueue.reset();
  for (const binding of affected) {
    if (binding.ws.readyState === WebSocket.OPEN) {
      sendJson(binding.ws, { type: "moss.status", state: "idle", message: "LocAvatar 会话已关闭" });
    }
  }
  broadcastLocAvatarStatus();
  broadcastJson({ type: "moss.status", state: "idle", message: "LocAvatar 会话已关闭" });
});

locAvatarHub.on("log", (level: string, message: string) => {
  const normalized = level === "error" || level === "warn" ? level : "info";
  broadcastJson({ type: "log", level: normalized, source: "avatar", message, ts: Date.now() });
});

locAvatarHub.on("stage", (evt: Record<string, unknown>) => {
  const stage = String(evt.stage || "");
  const turn = typeof evt.turn === "number" ? evt.turn : undefined;
  const text =
    typeof evt.text === "string"
      ? evt.text
      : typeof evt.reply === "string"
      ? evt.reply
      : typeof evt.transcript === "string"
      ? evt.transcript
      : undefined;
  const message = typeof evt.message === "string" ? evt.message : undefined;
  broadcastJson({ type: "locavatar.event", stage, turn, text, message, data: evt });
  if (stage === "reply_text" && text) {
    broadcastJson({
      type: "transcript.output",
      text,
      done: true,
      runId: turn !== undefined ? `locavatar-${turn}` : undefined,
      turnId: turn !== undefined ? `locavatar-turn-${turn}` : undefined,
    });
  }
  if (stage === "endpoint" && text) {
    broadcastJson({ type: "transcript.input", text, done: true, turn: turn !== undefined ? String(turn) : undefined });
  }
});

function viduStatusSignature(status: ViduSessionStatus): string {
  return JSON.stringify([
    status.phase,
    status.liveId ?? "",
    status.lastLiveId ?? "",
    status.platformStatus ?? "",
    status.model ?? "",
    status.message ?? "",
  ]);
}

function broadcastViduStatus(status: ViduSessionStatus): boolean {
  lastViduStatus = status;
  const sig = viduStatusSignature(status);
  if (sig === lastBroadcastViduStatusKey) {
    return false;
  }
  lastBroadcastViduStatusKey = sig;
  broadcastJson({ type: "vidu.status", status });
  return true;
}

function recordMossTrace(trace: MossProtocolTrace): void {
  recentMossTraces.push(trace);
  if (recentMossTraces.length > 1200) {
    recentMossTraces.splice(0, recentMossTraces.length - 1200);
  }
}

function getActiveViduSession(preferred?: ViduRealtimeSession | null): ViduRealtimeSession | null {
  if (preferred && preferred.isLive) return preferred;
  const liveList = Array.from(activeViduSessions.values()).filter((v) => v.isLive);
  return liveList.length > 0 ? liveList[liveList.length - 1] : null;
}

function getCurrentViduStatus(): ViduSessionStatus {
  const all = Array.from(activeViduSessions.values());
  if (all.length > 0) return all[all.length - 1].status;
  const unconfirmed = Array.from(unconfirmedViduSessions.values());
  if (unconfirmed.length > 0) return unconfirmed[unconfirmed.length - 1].status;
  return lastViduStatus;
}

const viduAvatarBufCache = new Map<string, { mtimeMs: number; buf: Buffer; mime: string; cacheKey: string }>();

function readAssetBufferForVidu(filename: string): { buf: Buffer; mime: string; cacheKey: string } | null {
  const safeName = path.basename(filename);
  const full = path.join(ASSETS_DIR, safeName);
  if (!fs.existsSync(full)) return null;
  const stat = fs.statSync(full);
  const cached = viduAvatarBufCache.get(safeName);
  if (cached && cached.mtimeMs === stat.mtimeMs) {
    return { buf: cached.buf, mime: cached.mime, cacheKey: cached.cacheKey };
  }
  const raw = fs.readFileSync(full);
  const compressed = compressBufferForGpu(raw, safeName);
  const mime = compressed !== raw ? "image/jpeg" : guessMime(safeName);
  const cacheKey = `${safeName}:${stat.mtimeMs}:${compressed.byteLength}`;
  viduAvatarBufCache.set(safeName, { mtimeMs: stat.mtimeMs, buf: compressed, mime, cacheKey });
  return { buf: compressed, mime, cacheKey };
}

// Live-streaming danmaku queue, priority scheduler, gift combo coalescer & cold-room warm-up
// (cyber-xiaoya-live & studio compatible)
let autoReplyDanmaku = true;
let idleChatterSec = 0; // 0 = off; 5..180 = auto warm-up seconds during live silence
let lastLiveActivityTs = Date.now();
let idleWarmupCursor = 0;
const recentDanmaku: DanmakuEvent[] = [];
const pendingDanmakuQueue = new PendingDanmakuQueue();
let danmakuFlushTimer: NodeJS.Timeout | null = null;
let danmakuSeq = 0;
const liveStats: LiveRoomStats = {
  totalDanmaku: 0,
  totalGifts: 0,
  totalGiftCount: 0,
  totalActions: 0,
  totalIdleNudges: 0,
  pendingQueue: 0,
  idleChatterSec: 0,
};

function getLiveStats(): LiveRoomStats {
  return {
    ...liveStats,
    pendingQueue: pendingDanmakuQueue.size,
    idleChatterSec,
  };
}

function broadcastLiveStats(): void {
  broadcastJson({ type: "live.stats", stats: getLiveStats() });
}

function getCurrentViduActions(): ViduActionQueueState {
  const active = getActiveViduSession();
  return active ? active.actionQueueState : { active: null, queued: [], recent: [] };
}

function setIdleChatterSeconds(sec: number): number {
  const n = Number(sec);
  if (!Number.isFinite(n) || n <= 0) {
    idleChatterSec = 0;
  } else {
    idleChatterSec = Math.max(5, Math.min(180, Math.round(n)));
  }
  lastLiveActivityTs = Date.now();
  broadcastJson({
    type: "live.config",
    autoReply: autoReplyDanmaku,
    webhookUrl: LIVE_WEBHOOK_URL,
    idleChatterSec,
  });
  broadcastLiveStats();
  return idleChatterSec;
}

function setAutoReplyDanmaku(next: boolean): void {
  autoReplyDanmaku = next;
  broadcastJson({
    type: "live.config",
    autoReply: autoReplyDanmaku,
    webhookUrl: LIVE_WEBHOOK_URL,
    idleChatterSec,
  });
}

function getActiveMossClient(preferred?: MossLiveClient | null): MossLiveClient | null {
  if (preferred && preferred.isOpen) return preferred;
  const openClients = Array.from(activeMossSessions.values()).filter((c) => c.isOpen);
  return openClients.length > 0 ? openClients[openClients.length - 1] : null;
}

function getActiveLiveMossClient(): MossLiveClient | null {
  const openClients = Array.from(activeLiveMossSessions).filter((c) => c.isOpen);
  return openClients.length > 0 ? openClients[openClients.length - 1] : null;
}

function isLocAvatarSpeechReady(): boolean {
  return resolveBackendForMode("live") === "locavatar" && locAvatarHub.isSessionOpen;
}

function getActiveLiveSpeechMossClient(preferred?: MossLiveClient | null): MossLiveClient | null {
  if (resolveBackendForMode("live") === "locavatar") return null;
  return getActiveMossClient(preferred);
}

let locAvatarComposeChain: Promise<void> = Promise.resolve();

function enqueueLocAvatarSay(text: string, priority: SayPriority, interrupt = false): boolean {
  const res = locAvatarLiveSayQueue.enqueue(text, { priority, interrupt });
  return res.accepted;
}

/** Serializes live LLM composition per batch; falls back to the deterministic template on failure. */
function enqueueLocAvatarDanmakuSpeech(
  priority: SayPriority,
  facts: string[],
  directive: string,
  fallback: string,
  shouldInterrupt: boolean
): void {
  locAvatarComposeChain = locAvatarComposeChain
    .catch(() => {})
    .then(async () => {
      let line = fallback;
      if (LOCAVATAR_LIVE_USE_LLM && isLiveLlmConfigured(LOCAVATAR_LLM_CONFIG)) {
        const composed = await composeLiveLine({
          config: LOCAVATAR_LLM_CONFIG,
          systemPrompt: locAvatarLiveSystemPrompt,
          facts,
          directive,
          onTiming: (timing) => {
            metrics.setGauge("llm_ttft_ms", timing.ttftMs);
            metrics.setGauge("llm_total_ms", timing.totalMs);
          },
        });
        if (composed) line = composed;
      }
      enqueueLocAvatarSay(line, priority, shouldInterrupt);
    });
}

function flushDanmakuBatch(preferredClient?: MossLiveClient | null, forceInterrupt = false): number {
  if (danmakuFlushTimer) {
    clearTimeout(danmakuFlushTimer);
    danmakuFlushTimer = null;
  }
  if (pendingDanmakuQueue.size === 0) return 0;
  const client = getActiveLiveSpeechMossClient(preferredClient);
  const useLocAvatar = !client && isLocAvatarSpeechReady();
  if (!client && !useLocAvatar) {
    pendingDanmakuQueue.clear();
    broadcastLiveStats();
    return 0;
  }

  // Priority scheduling: interrupt > superchat > gift > chat > enter (oldest first within same tier)
  const batch = pendingDanmakuQueue.takeBatch();
  lastLiveActivityTs = Date.now();
  const lines = batch.map(formatDanmakuLine).join("\n");
  const shouldInterrupt = forceInterrupt || batch.some((b) => Boolean(b.interrupt));
  const hasGift = batch.some((b) => b.danmakuType === "gift");
  const hasSuperchat = batch.some((b) => b.danmakuType === "superchat");
  const directive = pickDanmakuDirective(batch);

  let evtId: string | null = null;
  if (client) {
    client.injectMessage("user", lines);
    evtId = client.createResponse({
      instructions: directive,
      interrupt: shouldInterrupt,
    });
  } else {
    // LocAvatar patched bridge: text-driven say() turn queued with pacing + priority limits
    const priority: SayPriority = pickDanmakuSayPriority(batch);
    const spoken = batch.map(formatDanmakuSpeech).join("，");
    enqueueLocAvatarDanmakuSpeech(priority, batch.map(formatDanmakuLine), directive, spoken, shouldInterrupt);
  }

  // Trigger matching Vidu live gesture (type=9) with priority when a live Vidu session is active
  const activeVidu = getActiveViduSession();
  if (activeVidu) {
    const actionCue = inferViduActionFromDanmaku(batch);
    if (actionCue) {
      const ok = activeVidu.sendActionText(actionCue.text, {
        priority: actionCue.priority,
        source: actionCue.source,
      });
      if (ok) liveStats.totalActions += 1;
    }
  }

  for (const item of batch) {
    item.status = "dispatched";
    broadcastJson({ type: "live.danmaku", item });
  }
  broadcastLiveStats();

  broadcastJson({
    type: "log",
    level: "info",
    source: "gateway",
    message: useLocAvatar
      ? `💬 已投喂 ${batch.length} 条弹幕至 LocAvatar${shouldInterrupt ? " (立即打断)" : " (顺序口播)"}`
      : `💬 已投喂 ${batch.length} 条弹幕至 MOSS 1.1${shouldInterrupt ? " (立即打断)" : " (优先级排队)"}${evtId ? ` [${evtId.slice(-8)}]` : ""}`,
    ts: Date.now(),
  });

  if (pendingDanmakuQueue.size > 0) {
    danmakuFlushTimer = setTimeout(() => flushDanmakuBatch(), 250);
  }
  return batch.length;
}

function ingestDanmaku(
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
): DanmakuEvent {
  const danmakuType: DanmakuType =
    raw.danmakuType === "gift" || raw.danmakuType === "enter" || raw.danmakuType === "superchat"
      ? raw.danmakuType
      : "chat";
  const user = (raw.user || "直播间观众").trim().slice(0, 40) || "直播间观众";
  const content = (raw.content || (danmakuType === "gift" ? raw.gift || "送出礼物" : danmakuType === "enter" ? "进入直播间" : "")).trim().slice(0, 400);
  const giftName = raw.gift?.trim().slice(0, 60) || undefined;
  const giftCount = typeof raw.count === "number" && raw.count > 0 ? Math.round(raw.count) : danmakuType === "gift" ? 1 : undefined;
  lastLiveActivityTs = Date.now();
  liveStats.totalDanmaku += 1;
  if (danmakuType === "gift") {
    liveStats.totalGifts += 1;
    liveStats.totalGiftCount += giftCount ?? 1;
  }

  const activeClient = getActiveLiveSpeechMossClient(opts?.targetClient);
  const hasSpeechTarget = Boolean(activeClient) || isLocAvatarSpeechReady();
  const shouldReply = hasSpeechTarget && (opts?.replyNow ?? opts?.allowAutoReply ?? autoReplyDanmaku);

  // Gift combo coalescing: rapid same-user + same-gift events merge cleanly while pending in queue!
  if (shouldReply && danmakuType === "gift") {
    const giftKey = (giftName || content).toLowerCase();
    const existing = pendingDanmakuQueue.findGiftCombo(user, giftKey);
    if (existing) {
      existing.count = (existing.count || 1) + (giftCount || 1);
      existing.ts = Date.now();
      if (raw.interrupt) existing.interrupt = true;
      broadcastJson({ type: "live.danmaku", item: existing });
      broadcastLiveStats();
      if (existing.interrupt || opts?.replyNow) {
        flushDanmakuBatch(activeClient, Boolean(existing.interrupt));
      }
      return existing;
    }
  }

  const item: DanmakuEvent = {
    id: `dm-${Date.now()}-${++danmakuSeq}`,
    ts: Date.now(),
    user,
    content,
    danmakuType,
    gift: giftName,
    count: giftCount,
    source: (raw.source || "manual").trim().slice(0, 24),
    interrupt: Boolean(raw.interrupt),
    status: "received",
  };

  recentDanmaku.push(item);
  if (recentDanmaku.length > 60) {
    recentDanmaku.splice(0, recentDanmaku.length - 60);
  }

  if (shouldReply) {
    item.status = "queued";
    broadcastJson({ type: "live.danmaku", item });
    pendingDanmakuQueue.push(item);
    broadcastLiveStats();
    if (item.interrupt || opts?.replyNow || danmakuType === "superchat") {
      flushDanmakuBatch(activeClient, Boolean(item.interrupt));
    } else if (!danmakuFlushTimer) {
      // Keep fast 160ms response for chat/enter danmaku, while keeping 420ms window for gift combo coalescing!
      const debounceMs = danmakuType === "gift" ? 420 : 160;
      danmakuFlushTimer = setTimeout(() => flushDanmakuBatch(activeClient, false), debounceMs);
    }
  } else {
    broadcastJson({ type: "live.danmaku", item });
    broadcastLiveStats();
  }

  return item;
}

// Cold-room idle warm-up loop: ONLY runs for explicit appMode==="live" sessions when user enables idleChatterSec >= 5
const idleWarmupTimer = setInterval(() => {
  if (idleChatterSec < 5) return;
  if (pendingDanmakuQueue.size > 0) return;
  const liveClient = resolveBackendForMode("live") === "locavatar" ? null : getActiveLiveMossClient();
  if (!liveClient) {
    if (resolveBackendForMode("live") !== "locavatar" || locAvatarLiveSubscribers.size === 0 || !isLocAvatarSpeechReady()) return;
    const idleMs = Date.now() - lastLiveActivityTs;
    if (idleMs < idleChatterSec * 1000) return;
    lastLiveActivityTs = Date.now();
    const line = LOCAVATAR_IDLE_LINES[idleWarmupCursor % LOCAVATAR_IDLE_LINES.length];
    idleWarmupCursor += 1;
    liveStats.totalIdleNudges += 1;
    enqueueLocAvatarSay(line, "idle", false);
    broadcastLiveStats();
    broadcastJson({
      type: "log",
      level: "info",
      source: "gateway",
      message: `🎙 LocAvatar 冷场自动暖场已触发（静默 ${Math.round(idleMs / 1000)}s）`,
      ts: Date.now(),
    });
    return;
  }
  const idleMs = Date.now() - lastLiveActivityTs;
  if (idleMs < idleChatterSec * 1000) return;
  lastLiveActivityTs = Date.now();
  const directive = IDLE_WARMUP_DIRECTIVES[idleWarmupCursor % IDLE_WARMUP_DIRECTIVES.length];
  idleWarmupCursor += 1;
  liveStats.totalIdleNudges += 1;
  const evtId = liveClient.createResponse({ instructions: directive, interrupt: false });
  const activeVidu = getActiveViduSession();
  if (activeVidu && !activeVidu.actionQueueState.active) {
    if (activeVidu.sendActionText("自然微笑看着镜头并轻轻点头互动", { priority: "normal", source: "idle_warmup" })) {
      liveStats.totalActions += 1;
    }
  }
  broadcastLiveStats();
  broadcastJson({
    type: "log",
    level: "info",
    source: "gateway",
    message: `🎙 冷场自动暖场已触发（静默 ${Math.round(idleMs / 1000)}s${evtId ? ` · ${evtId.slice(-8)}` : ""}）`,
    ts: Date.now(),
  });
}, 1000);
idleWarmupTimer.unref();

function readJsonBody(req: http.IncomingMessage, maxBytes = 64 * 1024): Promise<Record<string, any>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (c: Buffer) => {
      total += c.byteLength;
      if (total > maxBytes) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        resolve(raw ? (JSON.parse(raw) as Record<string, any>) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

type EffectiveTurnMode = "avatar-gpu" | "avatar-mock" | "vidu-rtc" | "voice-fallback" | "voice-direct";

interface ChunkDiagnosticTrace {
  gwRecvTs: number;
  runId: string;
  turnId: string;
  chunkSeq: number;
  isFinal: boolean;
  isTail: boolean;
  inferMs: number;
  encodeMs?: number;
  rtf: number;
  payloadBytes: number;
  interChunkGapMs: number | null;
  mossAudioFirstTs: number | null;
  gwFirstSendTs?: number;
  firstAudioRecvTs?: number;
  lastAudioRecvTs?: number;
  sliceReadyTs?: number;
  gpuStartTs?: number;
  gpuEndTs?: number;
  sendEnqueueTs?: number;
  sendStartTs?: number;
  sendDoneTs?: number;
}

interface UpstreamAudioTrace {
  runId: string;
  chunkId: string;
  mossRecvTs: number;
  interPacketGapMs: number | null;
  gwSendAvatarTs: number | null;
  durationMs: number;
  bytes: number;
  route: "avatar" | "direct";
}

interface VideoSceneEventTrace {
  ts: number;
  source: "camera" | "screen";
  sceneVersion: number;
  frameHash: string;
  changed: boolean;
  keyFrame: boolean;
  refreshBurst?: boolean;
  captureSamples16k: number;
}

interface UnderrunWindowSnapshot {
  capturedAtTs: number;
  eventTs: number;
  runId: string;
  active: boolean;
  durationMs?: number;
  queuedMs: number;
  windowStartTs: number;
  windowEndTs: number;
  turnSummary: TurnDiagnosticSummary | null;
  upstreamAudio: UpstreamAudioTrace[];
  ackTraces: ChunkAckTrace[];
  mossTraces: MossProtocolTrace[];
  chunks: ChunkDiagnosticTrace[];
}

interface TurnDiagnosticSummary {
  runId: string;
  turnId: string;
  startedTs: number;
  appMode?: "1v1" | "live";
  requestedRenderMode?: RenderMode;
  avatarBindStateAtStart: string;
  avatarId: string | null;
  avatarImageHash: string | null;
  boundAvatarImageHashAtStart: string | null;
  hasVideoInput: boolean;
  videoSceneVersion: number | null;
  videoFrameHash: string | null;
  mode: EffectiveTurnMode;
  gpuChunks: number;
  directChunks: number;
  recoveredDirectChunks?: number;
  recoveredAudioMs?: number;
  fallbackAtTs: number | null;
  fallbackReason: string | null;
  lastSpeechStoppedTs: number | null;
  responseCreatedTs: number | null;
  responseAudioStartedTs: number | null;
  firstMossAudioTs: number | null;
  firstPacketWaitMs: number | null;
  maxUpstreamPacketGapMs: number | null;
  firstGwForwardTs: number | null;
  firstGpuChunkTs: number | null;
}

// Dual-aware 1V1 GPU credit flow control:
// Keeps the browser AudioWorklet smoothly stocked (~2.8s) even while ~2.5-3.0s is in flight across
// 960ms GPU slice accumulation + 330ms inference + SSH transfer, eliminating 3-7s mid-sentence MOSS stalls!
const TARGET_BROWSER_BUFFER_MS = 2800;
const MAX_PIPELINE_WATERMARK_MS = 6400;

interface ChunkAckTrace {
  ts: number;
  runId: string;
  chunkId: string;
  source: "pre-render-credit" | "credit-paced" | "vidu-paced" | "browser";
  browserQueuedMs: number;
  pipelineBufferedMs?: number;
}

const recentChunkTraces: ChunkDiagnosticTrace[] = [];
const recentUpstreamAudio: UpstreamAudioTrace[] = [];
const recentAckTraces: ChunkAckTrace[] = [];
const recentVideoSceneEvents: VideoSceneEventTrace[] = [];
const recentUnderrunWindows: UnderrunWindowSnapshot[] = [];
const recentTurnSummaries = new Map<string, TurnDiagnosticSummary>();
const globalLastChunkRecvTsByRun = new Map<string, number>();
const globalLastUpstreamRecvTsByRun = new Map<string, number>();
const globalMossFirstAudioTsByRun = new Map<string, number>();

function recordChunkTrace(trace: ChunkDiagnosticTrace): void {
  recentChunkTraces.push(trace);
  if (recentChunkTraces.length > 600) {
    recentChunkTraces.splice(0, recentChunkTraces.length - 600);
  }
}

function recordUpstreamAudio(trace: UpstreamAudioTrace): void {
  recentUpstreamAudio.push(trace);
  if (recentUpstreamAudio.length > 1200) {
    recentUpstreamAudio.splice(0, recentUpstreamAudio.length - 1200);
  }
}

function recordAckTrace(trace: ChunkAckTrace): void {
  recentAckTraces.push(trace);
  if (recentAckTraces.length > 1200) {
    recentAckTraces.splice(0, recentAckTraces.length - 1200);
  }
}

function recordVideoSceneEvent(evt: VideoSceneEventTrace): void {
  recentVideoSceneEvents.push(evt);
  if (recentVideoSceneEvents.length > 240) {
    recentVideoSceneEvents.splice(0, recentVideoSceneEvents.length - 240);
  }
}

function captureUnderrunWindowSnapshot(info: {
  runId: string;
  active: boolean;
  durationMs?: number;
  queuedMs: number;
  ts: number;
}): void {
  const windowStartTs = info.ts - 5000;
  const windowEndTs = info.ts + 5000;
  const snapshot: UnderrunWindowSnapshot = {
    capturedAtTs: Date.now(),
    eventTs: info.ts,
    runId: info.runId,
    active: info.active,
    durationMs: info.durationMs,
    queuedMs: info.queuedMs,
    windowStartTs,
    windowEndTs,
    turnSummary: recentTurnSummaries.get(info.runId) ? { ...recentTurnSummaries.get(info.runId)! } : null,
    upstreamAudio: recentUpstreamAudio.filter((u) => u.mossRecvTs >= windowStartTs && u.mossRecvTs <= windowEndTs),
    ackTraces: recentAckTraces.filter((a) => a.ts >= windowStartTs && a.ts <= windowEndTs),
    mossTraces: recentMossTraces.filter((m) => m.ts >= windowStartTs && m.ts <= windowEndTs),
    chunks: recentChunkTraces.filter((c) => c.gwRecvTs >= windowStartTs && c.gwRecvTs <= windowEndTs),
  };
  recentUnderrunWindows.push(snapshot);
  if (recentUnderrunWindows.length > 30) {
    recentUnderrunWindows.splice(0, recentUnderrunWindows.length - 30);
  }
  // Enrich the frozen snapshot with the post-5s tail once 5.2s have elapsed
  setTimeout(() => {
    snapshot.capturedAtTs = Date.now();
    snapshot.turnSummary = recentTurnSummaries.get(info.runId) ? { ...recentTurnSummaries.get(info.runId)! } : snapshot.turnSummary;
    snapshot.upstreamAudio = recentUpstreamAudio.filter((u) => u.mossRecvTs >= windowStartTs && u.mossRecvTs <= windowEndTs);
    snapshot.ackTraces = recentAckTraces.filter((a) => a.ts >= windowStartTs && a.ts <= windowEndTs);
    snapshot.mossTraces = recentMossTraces.filter((m) => m.ts >= windowStartTs && m.ts <= windowEndTs);
    snapshot.chunks = recentChunkTraces.filter((c) => c.gwRecvTs >= windowStartTs && c.gwRecvTs <= windowEndTs);
  }, 5200);
}

function upsertTurnSummary(runId: string, init: Partial<TurnDiagnosticSummary>): TurnDiagnosticSummary {
  let cur = recentTurnSummaries.get(runId);
  if (!cur) {
    cur = {
      runId,
      turnId: init.turnId ?? "",
      startedTs: init.startedTs ?? Date.now(),
      appMode: init.appMode,
      requestedRenderMode: init.requestedRenderMode,
      avatarBindStateAtStart: init.avatarBindStateAtStart ?? avatarClient.info.bindState ?? "idle",
      avatarId: init.avatarId ?? avatarClient.info.desiredAvatarId ?? null,
      avatarImageHash: init.avatarImageHash ?? avatarClient.info.desiredImageHash ?? null,
      boundAvatarImageHashAtStart: init.boundAvatarImageHashAtStart ?? avatarClient.info.boundImageHash ?? null,
      hasVideoInput: init.hasVideoInput ?? false,
      videoSceneVersion: init.videoSceneVersion ?? null,
      videoFrameHash: init.videoFrameHash ?? null,
      mode: init.mode ?? "voice-direct",
      gpuChunks: 0,
      directChunks: 0,
      fallbackAtTs: null,
      fallbackReason: null,
      lastSpeechStoppedTs: init.lastSpeechStoppedTs ?? null,
      responseCreatedTs: init.responseCreatedTs ?? null,
      responseAudioStartedTs: init.responseAudioStartedTs ?? null,
      firstMossAudioTs: null,
      firstPacketWaitMs: null,
      maxUpstreamPacketGapMs: null,
      firstGwForwardTs: null,
      firstGpuChunkTs: null,
    };
    recentTurnSummaries.set(runId, cur);
    if (recentTurnSummaries.size > 100) {
      const oldest = recentTurnSummaries.keys().next().value;
      if (oldest) recentTurnSummaries.delete(oldest);
    }
  } else {
    Object.assign(cur, init);
  }
  return cur;
}

function broadcastJson(msg: ServerControlMessage): void {
  const payload = JSON.stringify(msg);
  for (const c of connectedClients) {
    if (c.readyState === WebSocket.OPEN) c.send(payload);
  }
}

function sendJson(ws: WebSocket, msg: ServerControlMessage): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

avatarClient.on("status", (info) => {
  if (!info.connected) cachedIdleLoopPacket = null;
  broadcastJson({ type: "avatar.status", info });
  // Only bootstrap DEFAULT_AVATAR when user hasn't already selected/uploaded a character!
  // If user selected/uploaded while offline, avatarClient.handleJson("ready") auto-binds their portrait.
  if (info.connected && !avatarClient.hasDesiredAvatar && info.bindState === "idle") {
    const b64 = readAssetBase64ForGpu(DEFAULT_AVATAR);
    if (b64) {
      avatarClient.setDesiredAvatar(DEFAULT_AVATAR, b64, info.modelType);
    }
  }
});

avatarClient.on("log", (level: "info" | "warn" | "error", message: string) => {
  broadcastJson({ type: "log", level, source: "avatar", message, ts: Date.now() });
});

avatarClient.on("rtt", (rttMs: number) => {
  broadcastJson({ type: "telemetry", data: { avatarRttMs: rttMs } });
});

avatarClient.on("idle_loop", (buf: Uint8Array) => {
  cachedIdleLoopPacket = buf;
  for (const c of connectedClients) {
    if (c.readyState === WebSocket.OPEN) c.send(buf);
  }
});

avatarClient.on("interrupted", (info: { flushMs: number }) => {
  broadcastJson({ type: "telemetry", data: { interruptFlushMs: info.flushMs } });
});

// Single global diagnostics recorder: prevents 2x duplication when multiple browser tabs connect!
avatarClient.on("video_chunk", (buf: Uint8Array, meta: AvatarVideoChunkMeta) => {
  const nowTs = Date.now();
  const prevTs = globalLastChunkRecvTsByRun.get(meta.runId);
  const interChunkGapMs = prevTs !== undefined ? nowTs - prevTs : null;
  globalLastChunkRecvTsByRun.set(meta.runId, nowTs);
  if (globalLastChunkRecvTsByRun.size > 100) {
    const oldest = globalLastChunkRecvTsByRun.keys().next().value;
    if (oldest) globalLastChunkRecvTsByRun.delete(oldest);
  }

  const summary = recentTurnSummaries.get(meta.runId);
  if (summary) {
    summary.gpuChunks += 1;
    if (summary.firstGpuChunkTs === null) summary.firstGpuChunkTs = nowTs;
  }

  recordChunkTrace({
    gwRecvTs: nowTs,
    runId: meta.runId,
    turnId: meta.turnId,
    chunkSeq: meta.chunkSeq,
    isFinal: Boolean(meta.isFinal),
    isTail: Boolean(meta.isTail),
    inferMs: meta.inferMs,
    encodeMs: meta.encodeMs,
    rtf: meta.rtf,
    payloadBytes: meta.payloadBytes ?? buf.byteLength,
    interChunkGapMs,
    mossAudioFirstTs: globalMossFirstAudioTsByRun.get(meta.runId) ?? null,
    gwFirstSendTs: meta.gwFirstSendTs,
    firstAudioRecvTs: meta.firstAudioRecvTs,
    lastAudioRecvTs: meta.lastAudioRecvTs,
    sliceReadyTs: meta.sliceReadyTs,
    gpuStartTs: meta.gpuStartTs,
    gpuEndTs: meta.gpuEndTs,
  });
});

avatarClient.on(
  "chunk_sent",
  (info: {
    runId: string;
    chunkSeq: number;
    sendEnqueueTs?: number;
    sendStartTs?: number;
    sendDoneTs?: number;
  }) => {
    for (let i = recentChunkTraces.length - 1; i >= 0; i--) {
      const tr = recentChunkTraces[i];
      if (tr.runId === info.runId && tr.chunkSeq === info.chunkSeq) {
        tr.sendEnqueueTs = info.sendEnqueueTs;
        tr.sendStartTs = info.sendStartTs;
        tr.sendDoneTs = info.sendDoneTs;
        break;
      }
    }
  }
);

avatarClient.connect();

// HTTP Server (Health, Assets, Avatars list, Live Danmaku Webhook, Diagnostics)
const server = http.createServer((req, res) => {
  const originHeader = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
  const hostHeader = typeof req.headers.host === "string" ? req.headers.host : undefined;
  if (req.method === "OPTIONS") {
    for (const [key, value] of Object.entries(gatewayAuth.corsHeaders(originHeader, hostHeader))) {
      res.setHeader(key, value);
    }
    res.writeHead(204);
    res.end();
    return;
  }

  const urlObj = new URL(req.url || "/", `http://127.0.0.1:${PORT}`);
  if (!gatewayAuth.authorizeHttp(req, res, urlObj.pathname, urlObj.searchParams)) {
    return;
  }

  if (
    handleLocAvatarRoute(req, res, urlObj, {
      hub: locAvatarHub,
      readJsonBody,
      resolveRequestedRtmpUrl,
      isValidRtmpUrl,
      maskRtmpUrl,
      isRtmpHostAllowed,
      liveBackend: () => BRAIN_BACKEND_LIVE,
      transport: () => TRANSPORT,
      hasLiveKit: () => HAS_LIVEKIT,
      liveSubscriberCount: () => locAvatarLiveSubscribers.size,
      detachByWsId: detachLocAvatarByWsId,
      lastClientDiagnostics: () => lastLocAvatarClientStats,
    })
  ) {
    return;
  }

  if (
    handleLiveRoute(req, res, urlObj, {
      repoRoot: REPO_ROOT,
      port: PORT,
      readJsonBody,
      broadcastJson,
      oneToOneBackend: BRAIN_BACKEND_1V1,
      liveBackend: BRAIN_BACKEND_LIVE,
      transport: TRANSPORT,
      locAvatarLiveUseLlm: LOCAVATAR_LIVE_USE_LLM,
      liveLlmConfigured: isLiveLlmConfigured(LOCAVATAR_LLM_CONFIG),
      liveLlmConfig: LOCAVATAR_LLM_CONFIG,
      composeLiveLine,
      onLlmTiming: (timing) => {
        metrics.setGauge("llm_ttft_ms", timing.ttftMs);
        metrics.setGauge("llm_total_ms", timing.totalMs);
      },
      refreshMetricsGauges,
      getActiveMossClient: () => getActiveMossClient(),
      getActiveLiveMossClient: () => getActiveLiveMossClient(),
      getCurrentViduStatus,
      getCurrentViduActions,
      getAutoReplyDanmaku: () => autoReplyDanmaku,
      setAutoReplyDanmaku,
      getIdleChatterSec: () => idleChatterSec,
      setIdleChatterSeconds,
      getLiveStats,
      recentDanmaku,
      normalizeExternalDanmakuItem,
      ingestDanmaku,
      liveWebhookUrl: LIVE_WEBHOOK_URL,
      getStageControlState: () => stageControlState,
      updateStageControl,
      locAvatarHub,
      locAvatarLiveSayQueue,
      locAvatarLiveSubscribers,
      getLocAvatarLiveSystemPrompt: () => locAvatarLiveSystemPrompt,
      getLastLocAvatarClientStats: () => lastLocAvatarClientStats,
      enqueueLocAvatarSay,
      envLiveRtmpUrl: ENV_LIVE_RTMP_URL,
      resolveRequestedRtmpUrl,
      detectFfmpegCapabilities,
      probeRtmpEndpoint,
      isValidRtmpUrl,
      maskRtmpUrl,
      localRtmpRelay,
    })
  ) {
    return;
  }

  if (urlObj.pathname === "/api/moss/voices" && req.method === "GET") {
    const allCurated = [...customDesignedVoices, ...CURATED_MOSS_VOICES];
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        ok: true,
        canDesign: Boolean(MOSS_API_KEY),
        defaultVoice: DEFAULT_VOICE,
        voices: allCurated,
      })
    );
    return;
  }

  if (urlObj.pathname === "/api/moss/voices/design" && req.method === "POST") {
    if (!MOSS_API_KEY) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "MOSS_API_KEY 未配置" }));
      return;
    }
    readJsonBody(req)
      .then(async (body) => {
        const instruction = String(body.instruction || "").trim();
        const name = String(body.name || "定制女声").trim().slice(0, 24) || "定制女声";
        const sampleText =
          String(body.input || body.sampleText || "").trim() ||
          "晚上好呀，欢迎来到我的直播间，今晚想听我聊点什么呢？";
        if (!instruction) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "instruction 声音风格描述不能为空" }));
          return;
        }
        const gen = await mossApiRequestJson<{
          voice_id?: string;
          audio_url?: string;
          url?: string;
          data?: { voice_id?: string; url?: string; audio_url?: string };
        }>("POST", "/v1/audio/voice/generations", {
          model: "moss-voice-design-2.0",
          input: sampleText.slice(0, 200),
          instruction: instruction.slice(0, 400),
          delivery_method: "url",
          response_format: "mp3",
          sample_rate: 48000,
          create_voice: true,
        });
        const voiceId = gen.voice_id || gen.data?.voice_id || "";
        const previewUrl = gen.url || gen.audio_url || gen.data?.url || gen.data?.audio_url || "";
        if (!voiceId) {
          throw new Error("音色生成未返回 voice_id，请检查描述后重试");
        }
        const created: CuratedMossVoice = {
          id: voiceId,
          name,
          label: `✨ ${name} · AI定制女声`,
          gender: "female",
          category: "AI 定制",
          style: instruction.slice(0, 48),
          previewUrl: previewUrl || undefined,
          custom: true,
        };
        customDesignedVoices.unshift(created);
        if (customDesignedVoices.length > 20) customDesignedVoices.length = 20;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, voice: created, previewUrl }));
      })
      .catch((err) => {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
      });
    return;
  }

  if (urlObj.pathname === "/api/vidu/prewarm-avatar" && req.method === "POST") {
    if (!viduApi.hasKey) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, skipped: true, reason: "VIDU_API_KEY not configured" }));
      return;
    }
    readJsonBody(req, 8 * 1024 * 1024)
      .then(async (body) => {
        const avatarId = String(body.avatarId || DEFAULT_AVATAR);
        let buf: Buffer | undefined;
        let mime = "image/jpeg";
        let cacheKey: string | undefined;
        if (body.customAvatarBase64) {
          const raw = Buffer.from(String(body.customAvatarBase64), "base64");
          const compressed = compressBufferForGpu(raw, avatarId);
          buf = compressed;
          mime = compressed !== raw ? "image/jpeg" : "image/png";
          cacheKey = `custom:${avatarId}:${compressed.byteLength}:${compressed.subarray(0, 16).toString("hex")}`;
        } else {
          const asset = readAssetBufferForVidu(avatarId);
          if (asset) {
            buf = asset.buf;
            mime = asset.mime;
            cacheKey = asset.cacheKey;
          }
        }
        if (!buf) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Avatar asset not found" }));
          return;
        }
        const alreadyCached = viduApi.isImageCached(cacheKey);
        const uri = await viduApi.uploadImageBytes(buf, mime, cacheKey);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, cached: alreadyCached, avatarId, uriReady: Boolean(uri) }));
      })
      .catch((err) => {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
      });
    return;
  }

  if (urlObj.pathname === "/api/vidu/status" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        ok: true,
        hasViduKey: viduApi.hasKey,
        defaultViduModel: DEFAULT_VIDU_MODEL,
        session: getCurrentViduStatus(),
      })
    );
    return;
  }

  if (urlObj.pathname === "/api/vidu/credits" && req.method === "GET") {
    if (!viduApi.hasKey) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "VIDU_API_KEY not configured" }));
      return;
    }
    const forceRefresh = urlObj.searchParams.get("refresh") === "1";
    viduApi
      .getCredits(forceRefresh)
      .then((credits) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, credits }));
      })
      .catch((err) => {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: String(err) }));
      });
    return;
  }

  if (urlObj.pathname === "/api/vidu/avatars" && req.method === "GET") {
    if (!viduApi.hasKey) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "VIDU_API_KEY not configured" }));
      return;
    }
    const forceRefresh = urlObj.searchParams.get("refresh") === "1";
    viduApi
      .listAvatars(forceRefresh)
      .then((items) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, avatars: items }));
      })
      .catch((err) => {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: String(err) }));
      });
    return;
  }

  if (urlObj.pathname.startsWith("/api/vidu/avatar-image/") && req.method === "GET") {
    if (!viduApi.hasKey) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "VIDU_API_KEY not configured" }));
      return;
    }
    const avatarId = decodeURIComponent(urlObj.pathname.slice("/api/vidu/avatar-image/".length)).replace(/\/+$/, "");
    viduApi
      .fetchAvatarImage(avatarId)
      .then(({ buf, contentType }) => {
        res.writeHead(200, {
          "Content-Type": contentType,
          "Content-Disposition": "inline",
          "Cache-Control": "public, max-age=3600",
          "Access-Control-Allow-Origin": "*",
        });
        res.end(buf);
      })
      .catch((err) => {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: String(err) }));
      });
    return;
  }

  if (urlObj.pathname === "/api/vidu/action" && req.method === "POST") {
    readJsonBody(req)
      .then((body) => {
        const text = String(body.text || body.action || "").trim();
        const priority = body.priority === "high" ? "high" : "normal";
        const vidu = getActiveViduSession();
        if (!vidu) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "No active Vidu session" }));
          return;
        }
        if (!text) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "text is required" }));
          return;
        }
        if (vidu.sendActionText(text, { priority, source: "http" })) {
          liveStats.totalActions += 1;
          broadcastLiveStats();
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, actions: vidu.actionQueueState }));
      })
      .catch((err) => {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: String(err) }));
      });
    return;
  }

  if (urlObj.pathname === "/api/vidu/action/cancel-queued" && req.method === "POST") {
    const vidu = getActiveViduSession();
    if (!vidu) {
      res.writeHead(409, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "No active Vidu session" }));
      return;
    }
    const cancelledCount = vidu.cancelQueuedActions();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, cancelledCount, actions: vidu.actionQueueState }));
    return;
  }

  if (urlObj.pathname === "/api/vidu/interrupt" && req.method === "POST") {
    const vidu = getActiveViduSession();
    if (!vidu) {
      res.writeHead(409, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "No active Vidu session" }));
      return;
    }
    const { playedMs, sentSignal } = vidu.interrupt();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, playedMs, sentSignal }));
    return;
  }

  if (urlObj.pathname === "/api/vidu/recheck" && req.method === "POST") {
    readJsonBody(req)
      .then(async (body) => {
        const reqLiveId = body.liveId ? String(body.liveId) : "";
        const target =
          (reqLiveId && unconfirmedViduSessions.get(reqLiveId)) ||
          Array.from(unconfirmedViduSessions.values()).pop() ||
          Array.from(activeViduSessions.values()).pop();
        if (!target) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, confirmed: true, status: "none", session: getCurrentViduStatus() }));
          return;
        }
        const result = await target.recheckStopStatus(reqLiveId || undefined);
        if (result.confirmed && target.status.lastLiveId) {
          unconfirmedViduSessions.delete(target.status.lastLiveId);
        }
        // Broadcast only if session.on("status") didn't already broadcast this exact state (dedup double idle!)
        broadcastViduStatus(target.status);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, ...result, session: target.status }));
      })
      .catch((err) => {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: String(err) }));
      });
    return;
  }

  if (urlObj.pathname === "/api/vidu/stop" && req.method === "POST") {
    const sessions = [
      ...Array.from(activeViduSessions.values()),
      ...Array.from(unconfirmedViduSessions.values()),
    ];
    Promise.allSettled(sessions.map((s) => s.stop("http_manual_stop")))
      .then(() => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, session: getCurrentViduStatus() }));
      })
      .catch((err) => {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: String(err) }));
      });
    return;
  }

  if (urlObj.pathname === "/api/metrics" && req.method === "GET") {
    refreshMetricsGauges();
    if (urlObj.searchParams.get("format") === "prometheus") {
      res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" });
      res.end(metrics.toPrometheus());
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, ...metrics.snapshot() }));
    return;
  }

  if (urlObj.pathname === "/api/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        ok: true,
        hasMossKey: Boolean(MOSS_API_KEY),
        hasViduKey: viduApi.hasKey,
        defaultModel: DEFAULT_MODEL,
        defaultViduModel: DEFAULT_VIDU_MODEL,
        connectedTabs: connectedClients.size,
        avatarServer: avatarClient.info,
        avatarDiag: avatarClient.diagnosticsMeta,
        viduStatus: getCurrentViduStatus(),
        hasEnvRtmp: isValidRtmpUrl(ENV_LIVE_RTMP_URL),
        maskedEnvRtmpUrl: ENV_LIVE_RTMP_URL ? maskRtmpUrl(ENV_LIVE_RTMP_URL) : "",
        rtmpRelay: localRtmpRelay.status,
      })
    );
    return;
  }

  if (urlObj.pathname === "/api/diagnostics") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        ts: Date.now(),
        connectedTabs: connectedClients.size,
        avatarServer: avatarClient.info,
        avatarDiag: avatarClient.diagnosticsMeta,
        viduStatus: getCurrentViduStatus(),
        chunkCount: recentChunkTraces.length,
        turns: Array.from(recentTurnSummaries.values()),
        chunks: recentChunkTraces,
        upstreamAudio: recentUpstreamAudio,
        ackTraces: recentAckTraces,
        mossTraces: recentMossTraces,
        videoSceneEvents: recentVideoSceneEvents,
        underrunWindows: recentUnderrunWindows,
      })
    );
    return;
  }

  if (urlObj.pathname === "/api/avatars") {
    res.writeHead(200, { "Content-Type": "application/json" });
    const files = listAvatarFiles();
    res.end(
      JSON.stringify({
        defaultAvatar: DEFAULT_AVATAR,
        avatars: files.map((name) => {
          const meta = getAvatarLabel(name);
          return {
            id: name,
            label: meta.label,
            subtitle: meta.subtitle,
            personaKey: meta.personaKey ?? null,
            url: `/assets/${encodeURIComponent(name)}`,
            idleVideoUrl: findIdleVideoForAvatar(name),
          };
        }),
      })
    );
    return;
  }

  if (urlObj.pathname.startsWith("/assets/")) {
    const filename = path.basename(decodeURIComponent(urlObj.pathname.slice("/assets/".length)));
    const full = path.join(ASSETS_DIR, filename);
    if (!fs.existsSync(full)) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    const stat = fs.statSync(full);
    const mime = guessMime(filename);
    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range);
      const start = m && m[1] ? parseInt(m[1], 10) : 0;
      const end = m && m[2] ? Math.min(stat.size - 1, parseInt(m[2], 10)) : stat.size - 1;
      res.writeHead(206, {
        "Content-Range": `bytes ${start}-${end}/${stat.size}`,
        "Accept-Ranges": "bytes",
        "Content-Length": end - start + 1,
        "Content-Type": mime,
      });
      fs.createReadStream(full, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, {
      "Content-Type": mime,
      "Content-Length": stat.size,
      "Accept-Ranges": "bytes",
      "Cache-Control": "public, max-age=3600",
    });
    fs.createReadStream(full).pipe(res);
    return;
  }

  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "Not found" }));
});

const wss = new WebSocketServer({ noServer: true });
const rtmpWss = new WebSocketServer({ noServer: true });
const dycastWss = new WebSocketServer({ noServer: true });
const filterDycastDelivery = createDycastDeliveryFilter();

server.on("upgrade", (req, socket, head) => {
  const authResult = gatewayAuth.authorizeUpgrade(req);
  if (!authResult.ok) {
    rejectUpgrade(socket, authResult.status ?? 401, authResult.reason ?? "unauthorized");
    return;
  }
  const pathname = new URL(req.url || "/", `http://127.0.0.1:${PORT}`).pathname;
  if (pathname === "/ws") {
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
    return;
  }
  if (pathname === "/ws/rtmp-relay") {
    rtmpWss.handleUpgrade(req, socket, head, (ws) => {
      rtmpWss.emit("connection", ws, req);
    });
    return;
  }
  if (pathname === "/ws/dycast" || pathname === "/ws/danmaku") {
    dycastWss.handleUpgrade(req, socket, head, (ws) => {
      dycastWss.emit("connection", ws, req);
    });
    return;
  }
  socket.destroy();
});

// Native dycast / Douyin danmaku WebSocket receiver (dycast acts as WS client pushing DyMessage[] arrays)
dycastWss.on("connection", (ws) => {
  broadcastJson({
    type: "log",
    level: "info",
    source: "gateway",
    message: "✓ dycast / 外部弹幕 WebSocket 已直连到 /ws/dycast",
    ts: Date.now(),
  });
  ws.on("message", (data) => {
    try {
      const text = Buffer.isBuffer(data) ? data.toString("utf-8") : String(data);
      const parsed = JSON.parse(text);
      const list: Array<Record<string, any>> = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.events)
        ? parsed.events
        : Array.isArray(parsed?.messages)
        ? parsed.messages
        : [parsed];
      for (const entry of list) {
        if (!entry || typeof entry !== "object") continue;
        const norm = normalizeExternalDanmakuItem({ ...entry, source: entry.source || "dycast" });
        if (norm.skip) continue;
        if (!norm.content.trim() && norm.danmakuType === "chat") continue;
        const delivery = filterDycastDelivery(entry, norm.danmakuType === "gift", norm.count);
        if (!delivery) continue;
        ingestDanmaku(
          {
            user: norm.user,
            content: norm.content,
            danmakuType: norm.danmakuType,
            gift: norm.gift,
            count: delivery.count,
            source: norm.source,
            interrupt: norm.interrupt,
          },
          { allowAutoReply: norm.autoReply }
        );
      }
    } catch {
      // Ignore non-JSON heartbeat/ping frames
    }
  });
  ws.on("close", () => {
    broadcastJson({
      type: "log",
      level: "warn",
      source: "gateway",
      message: "dycast / 外部弹幕 WebSocket 已断开",
      ts: Date.now(),
    });
  });
});

rtmpWss.on("connection", (ws) => {
  const onStatus = (status: ReturnType<LocalRtmpRelay["status"]["valueOf"]> | any) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "rtmp.status", status }));
    }
  };
  const onLog = (level: "info" | "warn" | "error", message: string) => {
    broadcastJson({ type: "log", level, source: "gateway", message, ts: Date.now() });
  };
  localRtmpRelay.on("status", onStatus);
  localRtmpRelay.on("log", onLog);
  onStatus(localRtmpRelay.status);

  ws.on("message", async (data, isBinary) => {
    if (isBinary) {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      localRtmpRelay.writeChunk(buf);
      return;
    }
    try {
      const msg = JSON.parse(data.toString("utf-8"));
      if (msg.type === "start") {
        const targetUrl = resolveRequestedRtmpUrl({
          url: typeof msg.url === "string" ? msg.url : undefined,
          server: typeof msg.server === "string" ? msg.server : undefined,
          key: typeof msg.key === "string" ? msg.key : undefined,
          useEnv: Boolean(msg.useEnv),
        });
        if (!isValidRtmpUrl(targetUrl)) {
          onStatus({
            phase: "error",
            uptimeSec: 0,
            bytesIn: 0,
            lastError: "推流地址未配置或格式错误（需 rtmp:// 或 rtmps://）",
            message: "推流地址无效",
          });
          return;
        }
        await localRtmpRelay.start({
          rtmpUrl: targetUrl,
          fps: Number(msg.fps) || 30,
          videoBitrateKbps: Number(msg.videoBitrateKbps) || 3500,
          audioBitrateKbps: Number(msg.audioBitrateKbps) || 128,
        });
        broadcastJson({
          type: "log",
          level: "info",
          source: "gateway",
          message: `📡 已启动本机 FFmpeg RTMP 推流 → ${maskRtmpUrl(targetUrl)}`,
          ts: Date.now(),
        });
      } else if (msg.type === "stop") {
        await localRtmpRelay.stop("client_stop");
      }
    } catch (err) {
      onStatus({
        phase: "error",
        uptimeSec: 0,
        bytesIn: 0,
        lastError: String(err),
        message: `RTMP 推流控制错误：${String(err)}`,
      });
    }
  });

  ws.on("close", () => {
    localRtmpRelay.off("status", onStatus);
    localRtmpRelay.off("log", onLog);
    if (localRtmpRelay.isActive) {
      void localRtmpRelay.stop("ws_closed");
    }
  });
});

wss.on("connection", (ws) => {
  const wsId = `ws-${++wsIdSeq}`;
  connectedClients.add(ws);
  let moss: MossLiveClient | null = null;
  let vidu: ViduRealtimeSession | null = null;
  let sessionAppMode: "1v1" | "live" = "1v1";
  let renderMode: RenderMode = "avatar";
  let playbackMode: "client" | "server" = "client";
  let locAvatarSubId: number | null = null;
  let activeVideoSources = new Set<string>();
  let lastSpeechStoppedTs: number | null = null;
  let browserQueuedMs = 0;
  let unconfirmedForwardedMs = 0;
  const ownedRuns = new Set<string>();
  const activeTurnRunIds = new Map<string, string>(); // runId -> turnId (strictly active runs in THIS session!)
  const cancelledRuns = new Set<string>();
  const interruptedRuns = new Set<string>();
  const turnLockedToDirectRuns = new Set<string>();
  const completedMossRuns = new Set<string>();
  const stoppedMossRuns = new Set<string>();
  const directChunksByRun = new Map<string, number>();
  const avatarAudioChunksByRun = new Map<string, number>();
  const avatarVideoChunksByRun = new Map<string, number>();
  const avatarEndedRuns = new Map<string, string>();
  const renderCompleteSentRuns = new Set<string>();
  const localLastChunkRecvTsByRun = new Map<string, number>();
  const ackedMossChunksByRun = new Map<string, Set<string>>();
  const upstreamAudioDoneRuns = new Set<string>();
  const gpuInFlightMsByRun = new Map<string, number>();
  const pendingUpstreamAcksByRun = new Map<
    string,
    Array<{ turnId: string; chunkId: string; durationMs: number }>
  >();
  // Sample-exact unconfirmed GPU PCM buffer: guarantees 0 swallowed words & 0 duplicate samples on mid-turn GPU drop!
  const unconfirmedGpuPcmByRun = new Map<
    string,
    Array<{
      runId: string;
      turnId: string;
      chunkId: string;
      startSample16k: number;
      endSample16k: number;
      pcm16k: Uint8Array;
    }>
  >();
  const gpuSentSamples16kByRun = new Map<string, number>();
  const gpuDeliveredSamples16kByRun = new Map<string, number>();
  const runAvatarEpoch = new Map<string, number>();

  const resetSessionRunState = () => {
    browserQueuedMs = 0;
    unconfirmedForwardedMs = 0;
    ownedRuns.clear();
    activeTurnRunIds.clear();
    cancelledRuns.clear();
    interruptedRuns.clear();
    turnLockedToDirectRuns.clear();
    completedMossRuns.clear();
    stoppedMossRuns.clear();
    directChunksByRun.clear();
    avatarAudioChunksByRun.clear();
    avatarVideoChunksByRun.clear();
    avatarEndedRuns.clear();
    renderCompleteSentRuns.clear();
    localLastChunkRecvTsByRun.clear();
    ackedMossChunksByRun.clear();
    upstreamAudioDoneRuns.clear();
    gpuInFlightMsByRun.clear();
    pendingUpstreamAcksByRun.clear();
    unconfirmedGpuPcmByRun.clear();
    gpuSentSamples16kByRun.clear();
    gpuDeliveredSamples16kByRun.clear();
    runAvatarEpoch.clear();
  };

  const getExactGpuInFlightMs = (rid: string): number => {
    const sent = gpuSentSamples16kByRun.get(rid);
    const delivered = gpuDeliveredSamples16kByRun.get(rid) ?? 0;
    if (sent !== undefined) {
      return Math.max(0, (sent - delivered) / 16);
    }
    return gpuInFlightMsByRun.get(rid) ?? 0;
  };

  const getTotalPipelineBufferedMs = (runId?: string): number => {
    let inFlight = 0;
    if (runId) {
      inFlight = getExactGpuInFlightMs(runId);
    } else {
      for (const rid of activeTurnRunIds.keys()) inFlight += getExactGpuInFlightMs(rid);
    }
    return browserQueuedMs + unconfirmedForwardedMs + inFlight;
  };

  const sendMossChunkAck = (
    runId: string,
    turnId: string,
    chunkId: string,
    source: "pre-render-credit" | "credit-paced" | "vidu-paced" | "browser"
  ) => {
    if (!moss || !runId || !chunkId || cancelledRuns.has(runId)) return;
    let acked = ackedMossChunksByRun.get(runId);
    if (!acked) {
      acked = new Set<string>();
      ackedMossChunksByRun.set(runId, acked);
    }
    if (acked.has(chunkId)) return;
    acked.add(chunkId);
    moss.sendPlaybackChunkCompleted(runId, turnId, chunkId);
    recordAckTrace({
      ts: Date.now(),
      runId,
      chunkId,
      source,
      browserQueuedMs: Math.round(browserQueuedMs + unconfirmedForwardedMs),
      pipelineBufferedMs: Math.round(getTotalPipelineBufferedMs(runId)),
    });
  };

  const drainCreditAcks = (runId?: string) => {
    if (playbackMode !== "client" || renderMode !== "avatar") return;
    const keys = runId ? [runId] : Array.from(pendingUpstreamAcksByRun.keys());
    for (const rid of keys) {
      if (cancelledRuns.has(rid) || turnLockedToDirectRuns.has(rid)) {
        pendingUpstreamAcksByRun.delete(rid);
        continue;
      }
      // Once MOSS finishes generating audio for this turn, let the real browser AudioWorklet
      // ACK the remaining tail chunks and playback.completed so end-of-turn stays speaker-exact.
      if (upstreamAudioDoneRuns.has(rid)) continue;
      const list = pendingUpstreamAcksByRun.get(rid);
      if (!list || list.length === 0) continue;
      // Release ACKs proportionally to actual buffer headroom so MOSS streams smoothly at 1.0x
      // without bursting 20+ chunks at once OR starving the browser buffer!
      let releasedMs = 0;
      const baseBrowserMs = browserQueuedMs + unconfirmedForwardedMs;
      const basePipeMs = getTotalPipelineBufferedMs(rid);
      while (
        list.length > 0 &&
        baseBrowserMs + releasedMs < TARGET_BROWSER_BUFFER_MS &&
        basePipeMs + releasedMs < MAX_PIPELINE_WATERMARK_MS
      ) {
        const next = list.shift()!;
        releasedMs += Math.max(40, next.durationMs || 100);
        sendMossChunkAck(rid, next.turnId, next.chunkId, "pre-render-credit");
      }
      if (list.length === 0) pendingUpstreamAcksByRun.delete(rid);
    }
  };

  const detachLocAvatar = (reason: string) => {
    if (locAvatarSubId === null) return;
    locAvatarBindings.detachSub(locAvatarSubId, reason);
  };

  sendJson(ws, {
    type: "gateway.hello",
    hasMossKey: Boolean(MOSS_API_KEY),
    hasViduKey: viduApi.hasKey,
    brainBackend: BRAIN_BACKEND_DEFAULT,
    backends: { oneToOne: BRAIN_BACKEND_1V1, live: BRAIN_BACKEND_LIVE },
    hasLocAvatar: HAS_LOCAVATAR,
    transport: TRANSPORT,
    hasLiveKit: HAS_LIVEKIT,
    locAvatar: lastLocAvatarStatus,
    defaultModel: DEFAULT_MODEL,
    defaultViduModel: DEFAULT_VIDU_MODEL,
    defaultVoice: DEFAULT_VOICE,
    defaultAvatar: DEFAULT_AVATAR,
    avatarServer: avatarClient.info,
    viduStatus: getCurrentViduStatus(),
    viduActions: getCurrentViduActions(),
    liveConfig: {
      autoReply: autoReplyDanmaku,
      webhookUrl: LIVE_WEBHOOK_URL,
      idleChatterSec,
    },
    liveStats: getLiveStats(),
  });

  if (cachedIdleLoopPacket && ws.readyState === WebSocket.OPEN) {
    ws.send(cachedIdleLoopPacket);
  }

  const resolveFallbackReason = (): string | null => {
    if (renderMode !== "avatar") return null;
    if (!avatarClient.isConnected) return "gpu_disconnected";
    if (avatarClient.info.bindState === "binding") return "avatar_binding";
    if (avatarClient.info.bindState === "error") return "avatar_bind_error";
    if (!avatarClient.isReadyForDesiredAvatar) return "avatar_hash_mismatch";
    return null;
  };

  const resolveEffectiveMode = (runId?: string): EffectiveTurnMode => {
    if (renderMode === "voice") return "voice-direct";
    if (renderMode === "vidu") return vidu?.isLive ? "vidu-rtc" : "voice-fallback";
    if ((runId && turnLockedToDirectRuns.has(runId)) || !avatarClient.isReadyForDesiredAvatar) {
      return "voice-fallback";
    }
    return avatarClient.info.backend.includes("mock") ? "avatar-mock" : "avatar-gpu";
  };

  const sendMossPlaybackCompletedOnce = (runId: string, turnId: string) => {
    if (!moss || !runId || completedMossRuns.has(runId) || stoppedMossRuns.has(runId)) return;
    completedMossRuns.add(runId);
    activeTurnRunIds.delete(runId);
    pendingUpstreamAcksByRun.delete(runId);
    gpuInFlightMsByRun.delete(runId);
    unconfirmedGpuPcmByRun.delete(runId);
    gpuSentSamples16kByRun.delete(runId);
    gpuDeliveredSamples16kByRun.delete(runId);
    runAvatarEpoch.delete(runId);
    moss.sendPlaybackCompleted(runId, turnId);
  };

  const sendMossPlaybackStoppedOnce = (runId: string, turnId: string, playedAudioMs: number) => {
    if (!moss || !runId || stoppedMossRuns.has(runId) || completedMossRuns.has(runId)) return;
    stoppedMossRuns.add(runId);
    activeTurnRunIds.delete(runId);
    pendingUpstreamAcksByRun.delete(runId);
    gpuInFlightMsByRun.delete(runId);
    unconfirmedGpuPcmByRun.delete(runId);
    gpuSentSamples16kByRun.delete(runId);
    gpuDeliveredSamples16kByRun.delete(runId);
    runAvatarEpoch.delete(runId);
    moss.sendPlaybackStopped(runId, turnId, playedAudioMs);
  };

  const stopViduIfActive = async (reason = "client_hangup") => {
    if (!vidu) return;
    const cur = vidu;
    await cur.stop(reason);
    if (cur.status.phase === "unconfirmed" && cur.status.liveId) {
      unconfirmedViduSessions.set(cur.status.liveId, cur);
    } else if (cur.status.lastLiveId) {
      unconfirmedViduSessions.delete(cur.status.lastLiveId);
    }
    if (vidu === cur && cur.status.phase !== "creating" && cur.status.phase !== "stopping") {
      vidu = null;
      activeViduSessions.delete(ws);
    }
  };

  const notifyRenderComplete = (runId: string, turnId: string, totalChunks: number) => {
    if (cancelledRuns.has(runId) || renderCompleteSentRuns.has(runId)) return;
    renderCompleteSentRuns.add(runId);
    avatarEndedRuns.delete(runId);
    unconfirmedGpuPcmByRun.delete(runId);
    sendJson(ws, {
      type: "response.audio.done",
      runId,
      turnId,
      totalChunks,
      renderComplete: true,
    });
  };

  // Sample-exact recovery: flushes EVERY undelivered 16kHz PCM sample still queued in GPU RAM
  // straight to the browser as DIRECT_AUDIO_CHUNK (0 swallowed words, 0 duplicate audio, 0 playback_timeout!)
  const degradeRunToDirectWithPcmRecovery = (
    runId: string,
    turnId: string,
    reason: string,
    dropTs: number
  ) => {
    if (
      !activeTurnRunIds.has(runId) ||
      cancelledRuns.has(runId) ||
      completedMossRuns.has(runId) ||
      stoppedMossRuns.has(runId)
    ) {
      return;
    }
    turnLockedToDirectRuns.add(runId);
    gpuInFlightMsByRun.set(runId, 0);
    pendingUpstreamAcksByRun.delete(runId);

    const deliveredSamples = gpuDeliveredSamples16kByRun.get(runId) ?? 0;
    const buffered = unconfirmedGpuPcmByRun.get(runId) ?? [];
    unconfirmedGpuPcmByRun.delete(runId);

    let recoveredCount = 0;
    let recoveredSamples = 0;
    for (const item of buffered) {
      if (item.endSample16k <= deliveredSamples) continue; // 100% already delivered in a GPU video chunk!
      const trimSamples = Math.max(0, deliveredSamples - item.startSample16k);
      const pcmSlice = trimSamples > 0 ? item.pcm16k.subarray(trimSamples * 2) : item.pcm16k;
      if (pcmSlice.byteLength < 2) continue;
      const sliceSamples = pcmSlice.byteLength >> 1;
      const directCount = (directChunksByRun.get(runId) ?? 0) + 1;
      directChunksByRun.set(runId, directCount);
      recoveredCount += 1;
      recoveredSamples += sliceSamples;
      const pkt = encodeDirectAudioPacket(
        {
          runId: item.runId,
          turnId: item.turnId || turnId,
          chunkId: item.chunkId,
          sampleRate: 16000,
          durationMs: (sliceSamples / 16000) * 1000,
        },
        pcmSlice
      );
      if (ws.readyState === WebSocket.OPEN) ws.send(pkt);
    }

    const recoveredMs = Math.round((recoveredSamples / 16000) * 1000);
    const totalDirect = directChunksByRun.get(runId) ?? 0;
    const totalGpu = avatarVideoChunksByRun.get(runId) ?? 0;
    const summary = recentTurnSummaries.get(runId);
    if (summary) {
      if (summary.mode !== "voice-fallback") {
        summary.mode = "voice-fallback";
        summary.fallbackAtTs = dropTs;
        summary.fallbackReason = reason;
      }
      summary.directChunks = totalDirect;
      if (recoveredCount > 0) {
        summary.recoveredDirectChunks = (summary.recoveredDirectChunks ?? 0) + recoveredCount;
        summary.recoveredAudioMs = (summary.recoveredAudioMs ?? 0) + recoveredMs;
      }
    }

    sendJson(ws, {
      type: "telemetry",
      data: {
        activeTurnMode: "voice-fallback",
        activeTurnGpuChunks: totalGpu,
        activeTurnFallbackReason: reason,
        activeTurnFallbackAtTs: dropTs,
      },
    });
    if (recoveredCount > 0) {
      sendJson(ws, {
        type: "log",
        level: "warn",
        source: "gateway",
        message: `⚡ 话轮 ${runId.slice(0, 8)} 降级纯语音并精准补播未交付音频 ${recoveredMs}ms (${recoveredCount} 包，原因：${reason})`,
        ts: dropTs,
      });
    }

    // Only emit renderComplete AFTER all recovered PCM chunks have been sent, with exact total chunk count!
    if (upstreamAudioDoneRuns.has(runId) || avatarEndedRuns.has(runId)) {
      const resolvedTurnId = turnId || avatarEndedRuns.get(runId) || activeTurnRunIds.get(runId) || "";
      notifyRenderComplete(runId, resolvedTurnId, totalDirect + totalGpu);
    }
  };

  const onAvatarVideoChunk = (buf: Uint8Array, meta: AvatarVideoChunkMeta, chunkAvatarEpoch?: number) => {
    // Only route video chunks to the browser tab that owns this active runId, and NEVER emit stale chunks
    // after a turn has been cancelled, degraded to voice-fallback, or switched to a different character!
    if (
      !ownedRuns.has(meta.runId) ||
      !activeTurnRunIds.has(meta.runId) ||
      cancelledRuns.has(meta.runId) ||
      turnLockedToDirectRuns.has(meta.runId)
    ) {
      return;
    }
    const expectedEpoch = runAvatarEpoch.get(meta.runId);
    if (
      (expectedEpoch !== undefined && expectedEpoch !== avatarClient.currentAvatarEpoch) ||
      (chunkAvatarEpoch !== undefined && chunkAvatarEpoch !== avatarClient.currentAvatarEpoch)
    ) {
      return;
    }
    const nowTs = Date.now();
    const prevTs = localLastChunkRecvTsByRun.get(meta.runId);
    const interChunkGapMs = prevTs !== undefined ? nowTs - prevTs : null;
    localLastChunkRecvTsByRun.set(meta.runId, nowTs);

    const seenCount = (avatarVideoChunksByRun.get(meta.runId) ?? 0) + 1;
    avatarVideoChunksByRun.set(meta.runId, seenCount);

    // Advance exact 16kHz delivered sample cursor from this video packet's embedded PCM payload
    // and prune confirmed PCM from unconfirmedGpuPcmByRun!
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const metaLen = view.getUint32(1, true);
    const pcmBytesInChunk = buf.byteLength >= 9 + metaLen ? view.getUint32(5 + metaLen, true) : 0;
    const prevDelivered = gpuDeliveredSamples16kByRun.get(meta.runId) ?? 0;
    const newDelivered = prevDelivered + (pcmBytesInChunk >> 1);
    gpuDeliveredSamples16kByRun.set(meta.runId, newDelivered);
    const pendingBuf = unconfirmedGpuPcmByRun.get(meta.runId);
    if (pendingBuf && pendingBuf.length > 0) {
      let dropUntil = 0;
      while (dropUntil < pendingBuf.length && pendingBuf[dropUntil].endSample16k <= newDelivered) {
        dropUntil++;
      }
      if (dropUntil > 0) pendingBuf.splice(0, dropUntil);
    }

    const payloadBytes = meta.payloadBytes ?? buf.byteLength;
    const isTail = Boolean(meta.isTail);
    const isFinal = Boolean(meta.isFinal);
    const sliceMs = pcmBytesInChunk > 0 ? (pcmBytesInChunk / 2 / 16000) * 1000 : isTail ? 400 : avatarClient.info.sliceMs || 960;
    gpuInFlightMsByRun.set(meta.runId, Math.max(0, (gpuInFlightMsByRun.get(meta.runId) ?? 0) - sliceMs));
    unconfirmedForwardedMs += sliceMs;

    if (ws.readyState === WebSocket.OPEN) {
      ws.send(buf);
      sendJson(ws, {
        type: "telemetry",
        data: {
          avatarInferMs: meta.inferMs,
          avatarRtf: isTail ? undefined : meta.rtf,
          avatarFps: meta.fps,
          chunkGapMs: interChunkGapMs ?? undefined,
          payloadKb: Math.round(payloadBytes / 1024),
          encodeMs: meta.encodeMs,
          isTail,
          activeTurnMode: meta.backend.includes("mock") ? "avatar-mock" : "avatar-gpu",
          activeTurnGpuChunks: seenCount,
        },
      });
    }

    if (isFinal) {
      gpuInFlightMsByRun.delete(meta.runId);
      unconfirmedGpuPcmByRun.delete(meta.runId);
      notifyRenderComplete(meta.runId, meta.turnId, (directChunksByRun.get(meta.runId) ?? 0) + seenCount);
    } else {
      drainCreditAcks(meta.runId);
    }
  };

  const onAvatarTurnDone = (info: { runId: string; turnId: string; totalChunks: number }) => {
    if (!ownedRuns.has(info.runId) || turnLockedToDirectRuns.has(info.runId)) return;
    notifyRenderComplete(
      info.runId,
      info.turnId,
      (directChunksByRun.get(info.runId) ?? 0) + (info.totalChunks || (avatarVideoChunksByRun.get(info.runId) ?? 0))
    );
  };

  const onAvatarStatusChange = (info: { connected: boolean }) => {
    if (!info.connected) {
      // Strictly operate ONLY on currently ACTIVE turns of THIS session (never overwrite historical finished runs!)
      const dropTs = Date.now();
      for (const [runId, turnId] of Array.from(activeTurnRunIds.entries())) {
        if ((avatarAudioChunksByRun.get(runId) ?? 0) > 0 && !renderCompleteSentRuns.has(runId)) {
          degradeRunToDirectWithPcmRecovery(runId, turnId, "gpu_disconnected_mid_turn", dropTs);
        }
      }
    }
  };

  avatarClient.on("video_chunk", onAvatarVideoChunk);
  avatarClient.on("turn_done", onAvatarTurnDone);
  avatarClient.on("status", onAvatarStatusChange);

  const attachMossListeners = (client: MossLiveClient) => {
    client.on("trace", (trace: MossProtocolTrace) => {
      recordMossTrace(trace);
    });
    client.on("log", (level, message) => {
      sendJson(ws, { type: "log", level, source: "moss", message, ts: Date.now() });
    });
    client.on("status", (st) => {
      sendJson(ws, { type: "moss.status", ...st });
      // Critical P0 fix: if MOSS disconnects or errors unexpectedly, auto-hangup Vidu so credits never keep burning!
      if ((st.state === "error" || st.state === "idle") && vidu && (vidu.status.phase === "live" || vidu.status.phase === "creating" || vidu.status.phase === "connecting")) {
        sendJson(ws, {
          type: "log",
          level: "warn",
          source: "gateway",
          message: `⚠ MOSS 语音会话已断开 (${st.state})，自动联动挂断微度会话并核验停表`,
          ts: Date.now(),
        });
        void stopViduIfActive(`moss_${st.state}`);
      }
    });
    client.on("media.output", (m) => {
      sendJson(ws, { type: "moss.media_output", ...m });
    });
    client.on("standby", (s) => {
      sendJson(ws, { type: "moss.standby", ...s });
    });
    client.on("speech", (active: boolean) => {
      if (!active) {
        lastSpeechStoppedTs = Date.now();
      }
      sendJson(ws, { type: "moss.speech", active });
    });
    client.on("input.completed", (ic) => {
      sendJson(ws, { type: "input.completed", ...ic });
    });
    let lastVoiceActionTag = "";
    let lastVoiceActionTs = 0;
    let lastHostAutoActionTs = 0;

    client.on("transcript.input", (t) => {
      sendJson(ws, { type: "transcript.input", ...t });
      // Voice-controlled live gestures: speak "微笑 / 点头 / 挥手 / 比心 / 点赞 / 做个..." to drive Vidu directly!
      if (renderMode === "vidu" && vidu?.isLive && t.text) {
        const cue = inferViduActionFromText(t.text, "voice");
        if (cue) {
          const now = Date.now();
          const isDup = cue.tag === lastVoiceActionTag && now - lastVoiceActionTs < 2500;
          if (!isDup) {
            lastVoiceActionTag = cue.tag;
            lastVoiceActionTs = now;
            if (vidu.sendActionText(cue.text, { priority: "high", source: "voice" })) {
              liveStats.totalActions += 1;
              broadcastLiveStats();
              sendJson(ws, {
                type: "log",
                level: "info",
                source: "avatar",
                message: `🎙 语音控动作已触发「${cue.tag}」→ ${cue.text}`,
                ts: now,
              });
            }
          }
        }
      }
    });
    client.on("transcript.output", (t) => {
      sendJson(ws, { type: "transcript.output", ...t });
      if (renderMode === "vidu" && vidu?.isLive && t.done && t.text) {
        vidu.sendOutputText(t.text);
        const now = Date.now();
        if (now - lastVoiceActionTs >= 6000 && now - lastHostAutoActionTs >= 8000) {
          const hostCue = inferViduActionFromText(t.text, "host");
          if (hostCue && !vidu.actionQueueState.active) {
            lastHostAutoActionTs = now;
            if (vidu.sendActionText(hostCue.text, { priority: "normal", source: "host" })) {
              liveStats.totalActions += 1;
              broadcastLiveStats();
            }
          }
        }
      }
    });
    client.on("response.created", (rc) => {
      if (rc.runId) {
        ownedRuns.add(rc.runId);
        const nowTs = Date.now();
        const sceneMeta = client.currentVideoSceneMeta;
        upsertTurnSummary(rc.runId, {
          turnId: rc.turnId,
          appMode: sessionAppMode,
          requestedRenderMode: renderMode,
          hasVideoInput: activeVideoSources.size > 0,
          videoSceneVersion: sceneMeta?.sceneVersion ?? null,
          videoFrameHash: sceneMeta?.frameHash ?? null,
          lastSpeechStoppedTs,
          responseCreatedTs: nowTs,
        });
      }
      sendJson(ws, { type: "response.created", ...rc });
    });
    client.on("response.cancelled", (rc) => {
      sendJson(ws, { type: "response.cancelled", ...rc });
    });
    client.on("response.started", (r) => {
      ownedRuns.add(r.runId);
      activeTurnRunIds.set(r.runId, r.turnId);
      cancelledRuns.delete(r.runId);
      interruptedRuns.delete(r.runId);
      turnLockedToDirectRuns.delete(r.runId);
      completedMossRuns.delete(r.runId);
      stoppedMossRuns.delete(r.runId);
      renderCompleteSentRuns.delete(r.runId);
      upstreamAudioDoneRuns.delete(r.runId);
      ackedMossChunksByRun.delete(r.runId);
      pendingUpstreamAcksByRun.delete(r.runId);
      gpuInFlightMsByRun.set(r.runId, 0);
      directChunksByRun.set(r.runId, 0);
      avatarAudioChunksByRun.set(r.runId, 0);
      avatarVideoChunksByRun.set(r.runId, 0);
      avatarEndedRuns.delete(r.runId);
      unconfirmedGpuPcmByRun.delete(r.runId);
      gpuSentSamples16kByRun.set(r.runId, 0);
      gpuDeliveredSamples16kByRun.set(r.runId, 0);
      runAvatarEpoch.set(r.runId, avatarClient.currentAvatarEpoch);
      localLastChunkRecvTsByRun.delete(r.runId);
      globalLastUpstreamRecvTsByRun.delete(r.runId);
      const nowTs = Date.now();
      const fbReason = resolveFallbackReason();
      if (renderMode === "avatar" && fbReason) {
        // Lock this turn to direct voice fallback (next turn resumes GPU once bound & ready!)
        turnLockedToDirectRuns.add(r.runId);
      }
      const effMode = resolveEffectiveMode(r.runId);
      const sceneMeta = client.currentVideoSceneMeta;
      upsertTurnSummary(r.runId, {
        turnId: r.turnId,
        startedTs: nowTs,
        appMode: sessionAppMode,
        requestedRenderMode: renderMode,
        avatarBindStateAtStart: avatarClient.info.bindState ?? "idle",
        avatarId: avatarClient.info.desiredAvatarId ?? null,
        avatarImageHash: avatarClient.info.desiredImageHash ?? null,
        boundAvatarImageHashAtStart: avatarClient.info.boundImageHash ?? null,
        hasVideoInput: activeVideoSources.size > 0,
        videoSceneVersion: sceneMeta?.sceneVersion ?? null,
        videoFrameHash: sceneMeta?.frameHash ?? null,
        lastSpeechStoppedTs,
        responseAudioStartedTs: nowTs,
        mode: effMode,
        fallbackAtTs: fbReason ? nowTs : null,
        fallbackReason: fbReason,
      });
      sendJson(ws, {
        type: "telemetry",
        data: {
          activeTurnMode: effMode,
          activeTurnGpuChunks: 0,
          activeTurnFallbackReason: fbReason ?? undefined,
          activeTurnFallbackAtTs: fbReason ? nowTs : undefined,
        },
      });
      sendJson(ws, { type: "response.started", ...r });
      if (sessionAppMode === "live") lastLiveActivityTs = Date.now();
    });
    client.on("response.audio.done", (r) => {
      if (sessionAppMode === "live") lastLiveActivityTs = Date.now();
      upstreamAudioDoneRuns.add(r.runId);
      pendingUpstreamAcksByRun.delete(r.runId);
      if (renderMode === "vidu" && vidu?.isLive) {
        vidu.markTurnAudioDone(r.runId, r.turnId);
        sendJson(ws, {
          type: "response.audio.done",
          runId: r.runId,
          turnId: r.turnId,
          renderComplete: false,
        });
        return;
      }
      const sentToAvatar = avatarAudioChunksByRun.get(r.runId) ?? 0;
      if (sentToAvatar > 0 && avatarClient.isConnected && !turnLockedToDirectRuns.has(r.runId)) {
        avatarEndedRuns.set(r.runId, r.turnId);
        avatarClient.sendEndTurn(r.runId, r.turnId);
        sendJson(ws, {
          type: "response.audio.done",
          runId: r.runId,
          turnId: r.turnId,
          renderComplete: false,
        });
      } else {
        const directCount = directChunksByRun.get(r.runId) ?? 0;
        const avatarSeen = avatarVideoChunksByRun.get(r.runId) ?? 0;
        notifyRenderComplete(r.runId, r.turnId, directCount + avatarSeen);
      }
    });
    client.on("response.interrupt", (r) => {
      const firstInterrupt = !r.runId || !interruptedRuns.has(r.runId);
      if (r.runId) {
        cancelledRuns.add(r.runId);
        interruptedRuns.add(r.runId);
        activeTurnRunIds.delete(r.runId);
      }
      avatarEndedRuns.delete(r.runId);
      upstreamAudioDoneRuns.delete(r.runId);
      pendingUpstreamAcksByRun.delete(r.runId);
      gpuInFlightMsByRun.delete(r.runId);
      unconfirmedGpuPcmByRun.delete(r.runId);
      gpuSentSamples16kByRun.delete(r.runId);
      gpuDeliveredSamples16kByRun.delete(r.runId);
      runAvatarEpoch.delete(r.runId);
      browserQueuedMs = 0;
      unconfirmedForwardedMs = 0;
      if (firstInterrupt) {
        if (renderMode === "vidu" && vidu?.isLive) {
          const { playedMs } = vidu.interrupt(r.runId);
          sendMossPlaybackStoppedOnce(r.runId, r.turnId, playedMs);
        }
        if (avatarClient.isConnected) {
          avatarClient.sendInterrupt(r.runId, r.turnId);
        }
      }
      sendJson(ws, { type: "response.interrupt", ...r });
    });
    client.on("response.ended", (r) => {
      sendJson(ws, { type: "response.ended", ...r });
    });
    client.on("session.closed", (r) => {
      sendJson(ws, { type: "session.closed", ...r });
      if (vidu && (vidu.status.phase === "live" || vidu.status.phase === "creating" || vidu.status.phase === "connecting")) {
        void stopViduIfActive("moss_session_closed");
      }
    });
    client.on("rtt", (rttMs: number) => {
      sendJson(ws, { type: "telemetry", data: { mossRttMs: rttMs } });
    });
    client.on("audio", (evt: MossAudioChunkEvent) => {
      if (cancelledRuns.has(evt.runId)) return;
      ownedRuns.add(evt.runId);
      if (!activeTurnRunIds.has(evt.runId)) activeTurnRunIds.set(evt.runId, evt.turnId);
      if (!globalMossFirstAudioTsByRun.has(evt.runId)) {
        globalMossFirstAudioTsByRun.set(evt.runId, evt.recvTs);
      }
      const prevRecvTs = globalLastUpstreamRecvTsByRun.get(evt.runId);
      const interPacketGapMs = prevRecvTs !== undefined ? evt.recvTs - prevRecvTs : null;
      globalLastUpstreamRecvTsByRun.set(evt.runId, evt.recvTs);

      const summary = upsertTurnSummary(evt.runId, { turnId: evt.turnId });
      if (summary.firstMossAudioTs === null) {
        summary.firstMossAudioTs = evt.recvTs;
        if (summary.lastSpeechStoppedTs !== null) {
          summary.firstPacketWaitMs = Math.max(0, evt.recvTs - summary.lastSpeechStoppedTs);
        }
      }
      if (interPacketGapMs !== null) {
        summary.maxUpstreamPacketGapMs =
          summary.maxUpstreamPacketGapMs === null
            ? interPacketGapMs
            : Math.max(summary.maxUpstreamPacketGapMs, interPacketGapMs);
      }

      if (renderMode === "vidu" && vidu?.isLive) {
        const pcm24k = resamplePcm16Mono(evt.pcm, evt.sampleRate, 24000);
        vidu.enqueuePcm(evt.runId, evt.turnId, evt.chunkId, pcm24k);
        recordUpstreamAudio({
          runId: evt.runId,
          chunkId: evt.chunkId,
          mossRecvTs: evt.recvTs,
          interPacketGapMs,
          gwSendAvatarTs: Date.now(),
          durationMs: Math.round(evt.durationMs),
          bytes: pcm24k.byteLength,
          route: "avatar",
        });
      } else if (
        renderMode === "avatar" &&
        !turnLockedToDirectRuns.has(evt.runId) &&
        avatarClient.isReadyForDesiredAvatar
      ) {
        avatarAudioChunksByRun.set(evt.runId, (avatarAudioChunksByRun.get(evt.runId) ?? 0) + 1);
        const pcm16k = resamplePcm16Mono(evt.pcm, evt.sampleRate, 16000);
        const startSample16k = gpuSentSamples16kByRun.get(evt.runId) ?? 0;
        const endSample16k = startSample16k + (pcm16k.byteLength >> 1);
        gpuSentSamples16kByRun.set(evt.runId, endSample16k);
        const bufList = unconfirmedGpuPcmByRun.get(evt.runId) ?? [];
        bufList.push({
          runId: evt.runId,
          turnId: evt.turnId,
          chunkId: evt.chunkId,
          startSample16k,
          endSample16k,
          pcm16k: new Uint8Array(pcm16k),
        });
        unconfirmedGpuPcmByRun.set(evt.runId, bufList);
        if (!runAvatarEpoch.has(evt.runId)) {
          runAvatarEpoch.set(evt.runId, avatarClient.currentAvatarEpoch);
        }

        const sendTs = avatarClient.sendAudioChunk(evt.runId, evt.turnId, evt.chunkId, pcm16k);
        if (summary.firstGwForwardTs === null) summary.firstGwForwardTs = sendTs;
        gpuInFlightMsByRun.set(evt.runId, (gpuInFlightMsByRun.get(evt.runId) ?? 0) + evt.durationMs);
        if (playbackMode === "client" && evt.chunkId && !upstreamAudioDoneRuns.has(evt.runId)) {
          const list = pendingUpstreamAcksByRun.get(evt.runId) ?? [];
          list.push({ turnId: evt.turnId, chunkId: evt.chunkId, durationMs: evt.durationMs });
          pendingUpstreamAcksByRun.set(evt.runId, list);
          drainCreditAcks(evt.runId);
        }
        recordUpstreamAudio({
          runId: evt.runId,
          chunkId: evt.chunkId,
          mossRecvTs: evt.recvTs,
          interPacketGapMs,
          gwSendAvatarTs: sendTs,
          durationMs: Math.round(evt.durationMs),
          bytes: pcm16k.byteLength,
          route: "avatar",
        });
      } else {
        if (renderMode === "avatar" && (unconfirmedGpuPcmByRun.get(evt.runId)?.length ?? 0) > 0) {
          degradeRunToDirectWithPcmRecovery(
            evt.runId,
            evt.turnId,
            resolveFallbackReason() || "gpu_disconnected",
            Date.now()
          );
        }
        const directCount = (directChunksByRun.get(evt.runId) ?? 0) + 1;
        directChunksByRun.set(evt.runId, directCount);
        summary.directChunks = directCount;
        if (renderMode === "avatar") {
          turnLockedToDirectRuns.add(evt.runId);
          if (summary.mode !== "voice-fallback") {
            const fbReason = resolveFallbackReason() || "gpu_disconnected";
            const fbTs = Date.now();
            summary.mode = "voice-fallback";
            summary.fallbackAtTs = fbTs;
            summary.fallbackReason = fbReason;
            sendJson(ws, {
              type: "telemetry",
              data: {
                activeTurnMode: "voice-fallback",
                activeTurnGpuChunks: summary.gpuChunks,
                activeTurnFallbackReason: fbReason,
                activeTurnFallbackAtTs: fbTs,
              },
            });
            const reasonLabel =
              fbReason === "avatar_binding"
                ? "当前角色仍在 GPU 绑定中"
                : fbReason === "avatar_bind_error"
                ? "角色绑定失败"
                : fbReason === "avatar_hash_mismatch"
                ? "GPU 角色摘要未对齐"
                : "GPU 渲染未连通";
            sendJson(ws, {
              type: "log",
              level: "warn",
              source: "gateway",
              message: `⚠ 话轮 ${evt.runId.slice(0, 8)} 已降级纯语音（${reasonLabel}，本轮 GPU 分片=${summary.gpuChunks}，将在恢复就绪后的下一话轮切回视频）`,
              ts: fbTs,
            });
          }
        }
        recordUpstreamAudio({
          runId: evt.runId,
          chunkId: evt.chunkId,
          mossRecvTs: evt.recvTs,
          interPacketGapMs,
          gwSendAvatarTs: null,
          durationMs: Math.round(evt.durationMs),
          bytes: evt.pcm.byteLength,
          route: "direct",
        });
        const pkt = encodeDirectAudioPacket(
          {
            runId: evt.runId,
            turnId: evt.turnId,
            chunkId: evt.chunkId,
            sampleRate: evt.sampleRate,
            durationMs: evt.durationMs,
          },
          evt.pcm
        );
        if (ws.readyState === WebSocket.OPEN) ws.send(pkt);
      }
    });
  };

  ws.on("message", async (raw: WebSocket.RawData, isBinary: boolean) => {
    if (isBinary) {
      const buf = Buffer.isBuffer(raw)
        ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
        : new Uint8Array(raw as ArrayBuffer);
      const tag = buf[0];
      if (tag === BIN_TAG.MIC_AUDIO_PCM16) {
        const backendForMic = resolveBackendForMode(sessionAppMode);
        if (backendForMic === "locavatar") {
          if (locAvatarSubId !== null) {
            const pcm16k = buf.subarray(1);
            const targetRate =
              Number.isFinite(LOCAVATAR_MIC_RATE) && LOCAVATAR_MIC_RATE >= 8000 ? LOCAVATAR_MIC_RATE : 16000;
            // Browser AudioEngine always yields 16kHz mono PCM; resample when bridge expects another rate.
            const pcm = targetRate === 16000 ? pcm16k : resamplePcm16Mono(pcm16k, 16000, targetRate);
            locAvatarHub.sendPcm16(pcm);
          }
        } else if (moss?.isOpen) {
          moss.sendAudioPcm16(buf.subarray(1));
        }
      } else if ((tag === BIN_TAG.VIDEO_CAMERA || tag === BIN_TAG.VIDEO_SCREEN) && moss?.isOpen) {
        moss.sendTaggedVideoPacket(buf);
      }
      return;
    }

    let msg: ClientControlMessage;
    try {
      msg = JSON.parse(raw.toString("utf8")) as ClientControlMessage;
    } catch {
      return;
    }

    switch (msg.type) {
      case "session.start": {
        // Hard protocol boundary: ONLY explicit appMode === "live" may launch Vidu!
        // Omitting appMode (legacy clients) defaults safely to "1v1" so Vidu can never be billed accidentally.
        const requestedAppMode = msg.appMode === "live" ? "live" : "1v1";
        const sessionBackend = resolveBackendForMode(requestedAppMode);
        if (sessionBackend !== "locavatar" && !MOSS_API_KEY) {
          sendJson(ws, {
            type: "moss.status",
            state: "error",
            message: "MOSS_API_KEY is missing in .env",
          });
          return;
        }
        sessionAppMode = requestedAppMode;
        detachLocAvatar("session_restart");
        if (requestedAppMode !== "live" && msg.renderMode === "vidu" && sessionBackend !== "locavatar") {
          renderMode = "voice";
          sendJson(ws, {
            type: "log",
            level: "warn",
            source: "gateway",
            message: "⚠ 非直播间模式（或未显式声明 appMode=live）禁止启动微度 Vidu，已自动切回 MOSS-Live 1.1 纯语音直连（0 积分消耗）",
            ts: Date.now(),
          });
        } else {
          renderMode = msg.renderMode;
        }
        playbackMode = msg.config.playbackMode === "server" ? "server" : "client";
        activeVideoSources.clear();
        lastSpeechStoppedTs = null;
        resetSessionRunState();
        if (moss) {
          activeMossSessions.delete(ws);
          activeLiveMossSessions.delete(moss);
          await moss.closeGracefully();
          moss = null;
        }
        await stopViduIfActive("session_restart");

        if (sessionBackend === "locavatar") {
          // LocAvatar kernel: one GPU session owned by LocAvatarHub, fanned out to every browser via 0x40.
          // Owner lease: first session.start claims ownership; other 1v1 clients are rejected,
          // while live viewers attach as subscribers without restarting the running session.
          const sessionOpen = locAvatarHub.isSessionOpen;
          const currentOwner = locAvatarHub.owner;
          const otherOwnerActive = sessionOpen && currentOwner !== null && currentOwner !== wsId;
          if (otherOwnerActive && requestedAppMode !== "live") {
            sendJson(ws, {
              type: "log",
              level: "warn",
              source: "gateway",
              message: "LocAvatar GPU 会话被其他 1v1 会话占用，请稍后重试",
              ts: Date.now(),
            });
            sendJson(ws, { type: "moss.status", state: "error", message: "LocAvatar 会话忙（其他客户端占用）" });
            break;
          }
          const viewerOnly = otherOwnerActive;
          if (!viewerOnly && !locAvatarHub.claimOwner(wsId)) {
            sendJson(ws, {
              type: "log",
              level: "warn",
              source: "gateway",
              message: "LocAvatar GPU 会话租约被其他会话占用",
              ts: Date.now(),
            });
            sendJson(ws, { type: "moss.status", state: "error", message: "LocAvatar 会话忙（其他客户端占用）" });
            break;
          }
          sendJson(ws, { type: "moss.status", state: "connecting", message: "正在连接 LocAvatar GPU 内核..." });
          const backpressureState = { windowStart: Date.now(), windowDrops: 0 };
          const subId = locAvatarHub.subscribe((meta, payload) => {
            if (ws.readyState !== WebSocket.OPEN) return;
            if (ws.bufferedAmount > LOCAVATAR_BACKPRESSURE_BYTES) {
              metrics.inc("dropped_frames_total");
              const nowTs = Date.now();
              if (nowTs - backpressureState.windowStart > LOCAVATAR_BACKPRESSURE_WINDOW_MS) {
                backpressureState.windowStart = nowTs;
                backpressureState.windowDrops = 0;
              }
              backpressureState.windowDrops += 1;
              if (backpressureState.windowDrops >= LOCAVATAR_BACKPRESSURE_CLOSE_THRESHOLD) {
                metrics.inc("slow_consumer_closes");
                try {
                  ws.close(1013, "slow_consumer");
                } catch {
                  // ignore
                }
              }
              return;
            }
            ws.send(encodeLocAvatarMediaPacket(meta, payload));
          });
          locAvatarSubId = subId;
          if (requestedAppMode === "live") locAvatarLiveSubscribers.add(subId);
          locAvatarBindings.register({
            wsId,
            ws,
            subId,
            appMode: requestedAppMode,
            release: (reason) => {
              if (locAvatarSubId !== subId) return;
              locAvatarLiveSubscribers.delete(subId);
              locAvatarHub.unsubscribe(subId, reason);
              if (locAvatarHub.isOwner(wsId)) locAvatarHub.releaseOwner(wsId);
              locAvatarSubId = null;
            },
          });
          const personaPrompt = [
            msg.config.name ? `你是${msg.config.name}。` : "",
            msg.config.prompt || "",
            msg.config.instructions || "",
          ]
            .filter((s) => s && s.trim())
            .join("\n")
            .trim();
          locAvatarLiveSystemPrompt = personaPrompt;
          const locDialogue: LocAvatarDialogue = {
            language: (msg.locavatar?.language || LOCAVATAR_LANGUAGE || "zh").trim(),
            engine: (msg.locavatar?.engine || LOCAVATAR_ENGINE || "vidu").trim(),
            size: msg.locavatar?.size || LOCAVATAR_SIZE || undefined,
            systemPrompt: msg.locavatar?.systemPrompt || personaPrompt || undefined,
            historyLimit: msg.locavatar?.historyLimit,
          };
          try {
            if (!viewerOnly) {
              await locAvatarHub.startSession(locDialogue);
            }
            if (ws.readyState === WebSocket.OPEN) {
              sendJson(ws, {
                type: "moss.status",
                state: "ready",
                message: viewerOnly ? "已加入 LocAvatar 直播会话" : "LocAvatar 会话已就绪",
              });
              sendJson(ws, { type: "locavatar.status", status: locAvatarHub.getStatus() });
              if (TRANSPORT === "livekit" && HAS_LIVEKIT) {
                const role: "publisher" | "subscriber" =
                  requestedAppMode === "live" ? "subscriber" : locAvatarHub.isOwner(wsId) ? "publisher" : "subscriber";
                const identity = `momo-${role}-${Date.now().toString(36)}`;
                const signed = createLiveKitToken({
                  apiKey: LIVEKIT_API_KEY,
                  apiSecret: LIVEKIT_API_SECRET,
                  room: LIVEKIT_ROOM,
                  identity,
                  name: msg.config.name || identity,
                  role,
                  ttlSec: LIVEKIT_TOKEN_TTL_SEC,
                  metadata: JSON.stringify({ wsId }),
                });
                metrics.inc("livekit_tokens_issued");
                sendJson(ws, {
                  type: "livekit.token",
                  url: LIVEKIT_URL,
                  room: LIVEKIT_ROOM,
                  token: signed.token,
                  identity,
                  role,
                  expiresAt: signed.expiresAt,
                });
              }
            }
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            detachLocAvatar("start_failed");
            sendJson(ws, {
              type: "moss.status",
              state: "error",
              message: `LocAvatar 启动失败：${errMsg}`,
            });
          }
          break;
        }

        if (renderMode === "vidu") {
          if (!viduApi.hasKey) {
            sendJson(ws, {
              type: "moss.status",
              state: "error",
              message: "VIDU_API_KEY 未配置，请先在 .env 配置后再启动微度模式",
            });
            return;
          }
          sendJson(ws, {
            type: "moss.status",
            state: "connecting",
            message: "正在初始化微度数字人渲染会话...",
          });
          const session = new ViduRealtimeSession(viduApi);
          vidu = session;
          activeViduSessions.set(ws, session);
          const monitorPcm = msg.viduPcmMonitor === true && requestedAppMode === "live";
          if (monitorPcm) {
            // Only the controller that opted in and owns this Vidu session gets the paced PCM.
            session.on("pcm_fed", (pcm: Uint8Array, sequence: number, firstOfRun: boolean) => {
              if (vidu !== session || ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > 64 * 1024) return;
              const packet = new Uint8Array(6 + pcm.byteLength);
              packet[0] = BIN_TAG.VIDU_MONITOR_PCM;
              packet[1] = firstOfRun ? 1 : 0;
              new DataView(packet.buffer).setUint32(2, sequence, true);
              packet.set(pcm, 6);
              ws.send(packet);
            });
            session.on("pcm_interrupted", () => {
              if (vidu === session && ws.readyState === WebSocket.OPEN) {
                ws.send(Uint8Array.of(BIN_TAG.VIDU_MONITOR_PCM, 2));
              }
            });
          }
          session.on("status", (status: ViduSessionStatus) => {
            if (
              monitorPcm &&
              vidu === session &&
              ws.readyState === WebSocket.OPEN &&
              ["stopping", "idle", "error", "unconfirmed"].includes(status.phase)
            ) {
              ws.send(Uint8Array.of(BIN_TAG.VIDU_MONITOR_PCM, 3));
            }
            if (status.phase === "unconfirmed" && status.liveId) {
              unconfirmedViduSessions.set(status.liveId, session);
            } else if (status.phase === "idle" && status.lastLiveId) {
              unconfirmedViduSessions.delete(status.lastLiveId);
            }
            broadcastViduStatus(status);
          });
          session.on("log", (level, message) => {
            sendJson(ws, { type: "log", level, source: "avatar", message, ts: Date.now() });
          });
          session.on("rtc", (payload: { liveId: string; model: string; rtc: any }) => {
            sendJson(ws, { type: "vidu.rtc", ...payload });
          });
          session.on("actions", (state: ViduActionQueueState) => {
            broadcastJson({ type: "vidu.actions", state });
          });
          session.on("chunk_fed", ({ runId, turnId, chunkId }: { runId: string; turnId: string; chunkId: string }) => {
            sendMossChunkAck(runId, turnId, chunkId, "vidu-paced");
          });
          session.on("turn_fed", ({ runId, turnId }: { runId: string; turnId: string }) => {
            if (!cancelledRuns.has(runId)) {
              sendMossPlaybackCompletedOnce(runId, turnId);
              notifyRenderComplete(runId, turnId, 0);
            }
          });
          session.on("force_hangup", () => {
            if (vidu === session) {
              vidu = null;
              activeViduSessions.delete(ws);
            }
          });

          let imageBuffer: Buffer | undefined;
          let imageMime: string | undefined;
          let imageCacheKey: string | undefined;
          if (!msg.viduConfig?.avatarId) {
            if (msg.customAvatarBase64) {
              const raw = Buffer.from(msg.customAvatarBase64, "base64");
              const compressed = compressBufferForGpu(raw, msg.avatarId || "custom.png");
              imageBuffer = compressed;
              imageMime = compressed !== raw ? "image/jpeg" : "image/png";
              imageCacheKey = `custom:${msg.avatarId || "custom.png"}:${compressed.byteLength}:${compressed.subarray(0, 16).toString("hex")}`;
            } else {
              const asset = readAssetBufferForVidu(msg.avatarId || DEFAULT_AVATAR);
              if (asset) {
                imageBuffer = asset.buf;
                imageMime = asset.mime;
                imageCacheKey = asset.cacheKey;
              }
            }
          }

          try {
            const resolvedViduRtmpUrls = (msg.viduConfig?.rtmpUrls || [])
              .map((u) => (u === "__ENV__" ? ENV_LIVE_RTMP_URL : u))
              .filter((u) => isValidRtmpUrl(u));
            await session.start({
              model: msg.viduConfig?.model || DEFAULT_VIDU_MODEL,
              resolution: msg.viduConfig?.resolution || "720p",
              avatarId: msg.viduConfig?.avatarId,
              imageBuffer,
              imageMime,
              imageCacheKey,
              persona: msg.config.prompt,
              enableActionLib: msg.viduConfig?.enableActionLib ?? true,
              actionLibraryId: msg.viduConfig?.actionLibraryId,
              enableRecording: msg.viduConfig?.enableRecording,
              rtmpUrls: resolvedViduRtmpUrls.length > 0 ? resolvedViduRtmpUrls : undefined,
            });
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            if (vidu === session) {
              vidu = null;
              activeViduSessions.delete(ws);
            }
            if (errMsg === "VIDU_START_CANCELLED") {
              sendJson(ws, { type: "moss.status", state: "idle", message: "微度创建已取消" });
              return;
            }
            sendJson(ws, {
              type: "moss.status",
              state: "error",
              message: `微度启动失败：${errMsg}`,
            });
            return;
          }
          // Re-check if WS closed while Vidu was starting
          if (ws.readyState !== WebSocket.OPEN) {
            await stopViduIfActive("ws_closed_during_start");
            return;
          }
        } else if (renderMode === "avatar" && (msg.customAvatarBase64 || msg.avatarId)) {
          const targetAvatarId = msg.avatarId || DEFAULT_AVATAR;
          const b64 = msg.customAvatarBase64
            ? compressBase64ForGpu(msg.customAvatarBase64, targetAvatarId)
            : readAssetBase64ForGpu(targetAvatarId);
          if (b64) {
            const res = avatarClient.setDesiredAvatar(targetAvatarId, b64, avatarClient.info.modelType);
            if (res.changed) cachedIdleLoopPacket = null;
          }
        }

        moss = new MossLiveClient({
          apiKey: MOSS_API_KEY,
          wsBaseUrl: MOSS_WS_URL,
          config: msg.config,
          enableVideo: msg.enableVideo ?? true,
        });
        activeMossSessions.set(ws, moss);
        if (sessionAppMode === "live") {
          activeLiveMossSessions.add(moss);
          lastLiveActivityTs = Date.now();
        }
        attachMossListeners(moss);
        moss.connect();
        break;
      }

      case "session.stop": {
        // Trigger Vidu stop + MOSS close together so session_stop owns the single shared stop task cleanly
        resetSessionRunState();
        detachLocAvatar("session_stop");
        const viduStopTask = stopViduIfActive("session_stop");
        if (moss) {
          activeMossSessions.delete(ws);
          activeLiveMossSessions.delete(moss);
          await moss.closeGracefully();
          moss = null;
        }
        await viduStopTask;
        break;
      }

      case "vidu.action": {
        if (vidu?.isLive) {
          if (vidu.sendActionText(msg.text, { priority: msg.priority, source: "manual" })) {
            liveStats.totalActions += 1;
            broadcastLiveStats();
          }
        } else {
          sendJson(ws, {
            type: "log",
            level: "warn",
            source: "avatar",
            message: "微度会话未处于实时状态，无法触发动作",
            ts: Date.now(),
          });
        }
        break;
      }

      case "vidu.action.cancel_queued": {
        if (vidu?.isLive) {
          const count = vidu.cancelQueuedActions();
          if (count === 0) {
            sendJson(ws, {
              type: "log",
              level: "info",
              source: "avatar",
              message: "当前没有排队中的后续动作（正在执行的动作不受影响）",
              ts: Date.now(),
            });
          }
        } else {
          sendJson(ws, {
            type: "log",
            level: "warn",
            source: "avatar",
            message: "微度会话未处于实时状态，无排队动作可撤销",
            ts: Date.now(),
          });
        }
        break;
      }

      case "vidu.interrupt": {
        if (vidu?.isLive) {
          vidu.interrupt();
        }
        break;
      }

      case "vidu.stop": {
        await stopViduIfActive(msg.reason || "manual_vidu_stop");
        break;
      }

      case "vidu.recheck": {
        const target =
          (msg.liveId && unconfirmedViduSessions.get(msg.liveId)) ||
          vidu ||
          Array.from(unconfirmedViduSessions.values()).pop();
        if (target) {
          const res = await target.recheckStopStatus(msg.liveId);
          if (res.confirmed && target.status.lastLiveId) {
            unconfirmedViduSessions.delete(target.status.lastLiveId);
          }
          // Only notify if session.on("status") did not already emit this exact status!
          const emitted = broadcastViduStatus(target.status);
          if (!emitted && target.status.phase !== "idle") {
            sendJson(ws, { type: "vidu.status", status: target.status });
          }
        } else {
          sendJson(ws, { type: "vidu.status", status: getCurrentViduStatus() });
        }
        break;
      }

      case "session.update": {
        moss?.updateConfig(msg.config);
        break;
      }

      case "media.output.configure": {
        moss?.configureMediaOutput({
          deliveryLeadMs: msg.deliveryLeadMs,
          speed: msg.speed,
          volumeDb: msg.volumeDb,
        });
        break;
      }

      case "live.danmaku": {
        ingestDanmaku(
          {
            user: msg.user,
            content: msg.content,
            danmakuType: msg.danmakuType,
            gift: msg.gift,
            count: msg.count,
            source: msg.source || "studio",
            interrupt: msg.interrupt,
          },
          { targetClient: moss, replyNow: msg.replyNow }
        );
        break;
      }

      case "live.danmaku.config": {
        autoReplyDanmaku = Boolean(msg.autoReply);
        broadcastJson({
          type: "live.config",
          autoReply: autoReplyDanmaku,
          webhookUrl: LIVE_WEBHOOK_URL,
          idleChatterSec,
        });
        break;
      }

      case "live.idle_config": {
        setIdleChatterSeconds(Number(msg.idleChatterSec ?? 0));
        break;
      }

      case "live.speak": {
        if (BRAIN_BACKEND_LIVE === "locavatar" && !moss?.isOpen) {
          if (sessionAppMode === "live") lastLiveActivityTs = Date.now();
          const ok = locAvatarHub.say(msg.speech, Boolean(msg.interrupt));
          sendJson(ws, {
            type: "log",
            level: ok ? "info" : "warn",
            source: "gateway",
            message: ok
              ? `📢 LocAvatar 已下发原样口播${msg.interrupt ? " (立即打断)" : ""}`
              : "LocAvatar 会话未就绪，无法下发口播",
            ts: Date.now(),
          });
          break;
        }
        if (!moss?.isOpen) {
          sendJson(ws, {
            type: "log",
            level: "warn",
            source: "gateway",
            message: "请先开启 MOSS-Live 通话后再发送直播口播",
            ts: Date.now(),
          });
          break;
        }
        if (sessionAppMode === "live") lastLiveActivityTs = Date.now();
        const evtId = moss.createResponse({
          speech: msg.speech,
          interrupt: msg.interrupt,
          eventId: msg.eventId,
        });
        sendJson(ws, {
          type: "log",
          level: "info",
          source: "gateway",
          message: `📢 已下发原样口播${msg.interrupt ? " (立即打断)" : ""}${evtId ? ` [${evtId.slice(-8)}]` : ""}`,
          ts: Date.now(),
        });
        break;
      }

      case "live.instruct": {
        if (BRAIN_BACKEND_LIVE === "locavatar" && !moss?.isOpen) {
          if (sessionAppMode === "live") lastLiveActivityTs = Date.now();
          // LocAvatar has no instruction channel: compose via live LLM or refuse (never read verbatim).
          if (LOCAVATAR_LIVE_USE_LLM && isLiveLlmConfigured(LOCAVATAR_LLM_CONFIG)) {
            if (!locAvatarHub.isSessionOpen) {
              sendJson(ws, {
                type: "log",
                level: "warn",
                source: "gateway",
                message: "LocAvatar 会话未就绪，无法下发指令",
                ts: Date.now(),
              });
              break;
            }
            const line = await composeLiveLine({
              config: LOCAVATAR_LLM_CONFIG,
              systemPrompt: locAvatarLiveSystemPrompt,
              directive: msg.instructions,
              onTiming: (timing) => {
                metrics.setGauge("llm_ttft_ms", timing.ttftMs);
                metrics.setGauge("llm_total_ms", timing.totalMs);
              },
            });
            if (!line) {
              sendJson(ws, {
                type: "log",
                level: "warn",
                source: "gateway",
                message: "🎬 直播 LLM 指令合成失败/超时，已忽略（不会原样朗读指令）",
                ts: Date.now(),
              });
              break;
            }
            const accepted = enqueueLocAvatarSay(line, "manual", Boolean(msg.interrupt));
            sendJson(ws, {
              type: "log",
              level: accepted ? "info" : "warn",
              source: "gateway",
              message: accepted
                ? `🎬 已按直播指令生成口播${msg.interrupt ? " (立即打断)" : ""}`
                : "LocAvatar 会话未就绪，无法下发指令",
              ts: Date.now(),
            });
            break;
          }
          sendJson(ws, {
            type: "log",
            level: "warn",
            source: "gateway",
            message: "🎬 LocAvatar 未启用直播 LLM 模式（LOCAVATAR_LIVE_USE_LLM + LOCAVATAR_LLM_*），拒绝原样朗读指令",
            ts: Date.now(),
          });
          break;
        }
        if (!moss?.isOpen) {
          sendJson(ws, {
            type: "log",
            level: "warn",
            source: "gateway",
            message: "请先开启 MOSS-Live 通话后再发送指令播报",
            ts: Date.now(),
          });
          break;
        }
        if (sessionAppMode === "live") lastLiveActivityTs = Date.now();
        const evtId = moss.createResponse({
          instructions: msg.instructions,
          interrupt: msg.interrupt,
          eventId: msg.eventId,
        });
        sendJson(ws, {
          type: "log",
          level: "info",
          source: "gateway",
          message: `🎬 已下发直播指令${msg.interrupt ? " (立即打断)" : ""}${evtId ? ` [${evtId.slice(-8)}]` : ""}`,
          ts: Date.now(),
        });
        break;
      }

      case "live.cancel": {
        if (vidu?.isLive) {
          vidu.interrupt();
        }
        if (BRAIN_BACKEND_LIVE === "locavatar" && !moss?.isOpen) {
          locAvatarLiveSayQueue.reset();
          const ok = locAvatarHub.cancel();
          sendJson(ws, {
            type: "log",
            level: "warn",
            source: "gateway",
            message: ok ? "✋ 已向 LocAvatar 发送 cancel 取消当前播报" : "LocAvatar 会话未就绪，无法取消播报",
            ts: Date.now(),
          });
          break;
        }
        if (moss?.isOpen) {
          moss.cancelResponse({ runId: msg.runId, eventId: msg.eventId });
          sendJson(ws, {
            type: "log",
            level: "warn",
            source: "gateway",
            message: "✋ 已向 MOSS 1.1 发送 response.cancel 取消播报",
            ts: Date.now(),
          });
        }
        break;
      }

      case "render.mode": {
        renderMode = msg.mode;
        sendJson(ws, {
          type: "log",
          level: "info",
          source: "gateway",
          message: `Render mode switched to: ${renderMode}`,
          ts: Date.now(),
        });
        break;
      }

      case "locavatar.say": {
        if (locAvatarHub.owner && !locAvatarHub.isOwner(wsId)) {
          sendJson(ws, {
            type: "log",
            level: "warn",
            source: "gateway",
            message: "仅会话 owner 可下发 LocAvatar 口播",
            ts: Date.now(),
          });
          break;
        }
        const ok = locAvatarHub.say(msg.text, Boolean(msg.interrupt));
        sendJson(ws, {
          type: "log",
          level: ok ? "info" : "warn",
          source: "gateway",
          message: ok ? `📢 LocAvatar 已下发口播${msg.interrupt ? " (立即打断)" : ""}` : "LocAvatar 会话未就绪，无法口播",
          ts: Date.now(),
        });
        break;
      }

      case "locavatar.cancel": {
        if (locAvatarHub.owner && !locAvatarHub.isOwner(wsId)) {
          sendJson(ws, {
            type: "log",
            level: "warn",
            source: "gateway",
            message: "仅会话 owner 可取消 LocAvatar 口播",
            ts: Date.now(),
          });
          break;
        }
        locAvatarLiveSayQueue.reset();
        locAvatarHub.cancel();
        break;
      }

      case "locavatar.media.mode": {
        if (locAvatarSubId === null) break;
        const paused = msg.mode === "livekit";
        locAvatarHub.setSubscriberPaused(locAvatarSubId, paused);
        locAvatarBindings.setMediaMode(locAvatarSubId, paused ? "livekit" : "ws");
        if (paused) metrics.inc("livekit_media_pauses");
        sendJson(ws, {
          type: "log",
          level: "info",
          source: "gateway",
          message: paused
            ? "🎥 已切换到 LiveKit 传输，暂停 WS fMP4 推流"
            : "🎥 已切回 WS fMP4 传输",
          ts: Date.now(),
        });
        break;
      }

      case "diagnostics.locavatar": {
        const stats = msg.stats;
        lastLocAvatarClientStats = { ...stats, wsId, ts: msg.ts ?? Date.now() };
        const prevTransport = locAvatarClientTransportByWs.get(wsId) ?? "ws";
        if (stats.transport === "livekit" && prevTransport !== "livekit") {
          metrics.inc("livekit_join_ok");
        }
        const lkError = stats.lastLivekitError || "";
        if (lkError && locAvatarClientLastLkErrorByWs.get(wsId) !== lkError) {
          metrics.inc("livekit_join_fail");
        }
        locAvatarClientLastLkErrorByWs.set(wsId, lkError);
        locAvatarClientTransportByWs.set(wsId, stats.transport);
        metrics.setGauge("client_latency_ms", Math.round(stats.latencySec * 1000));
        metrics.setGauge("client_buffered_ms", Math.round(stats.bufferedSec * 1000));
        metrics.setGauge("client_seek_count", stats.seekCount);
        metrics.setGauge("client_reset_count", stats.resetCount);
        break;
      }

      case "livekit.token.request": {
        if (!HAS_LIVEKIT) {
          sendJson(ws, {
            type: "log",
            level: "warn",
            source: "gateway",
            message: "LIVEKIT_* 未配置，无法签发 LiveKit token",
            ts: Date.now(),
          });
          break;
        }
        // Server-decided room & role (never trust client-provided room/role).
        const room = LIVEKIT_ROOM;
        let role: "publisher" | "subscriber";
        if (sessionAppMode === "live") {
          role = "subscriber";
        } else if (locAvatarHub.isOwner(wsId) && locAvatarHub.isSessionOpen) {
          role = "publisher";
        } else {
          sendJson(ws, {
            type: "log",
            level: "warn",
            source: "gateway",
            message: "LiveKit token 请求被拒绝：仅活跃 1v1 会话 owner 可获取 publisher token",
            ts: Date.now(),
          });
          break;
        }
        const identity = `momo-${role}-${wsId}-${Date.now().toString(36)}`;
        const signed = createLiveKitToken({
          apiKey: LIVEKIT_API_KEY,
          apiSecret: LIVEKIT_API_SECRET,
          room,
          identity,
          name: identity,
          role,
          ttlSec: LIVEKIT_TOKEN_TTL_SEC,
          metadata: JSON.stringify({ wsId }),
        });
        metrics.inc("livekit_tokens_issued");
        sendJson(ws, {
          type: "livekit.token",
          url: LIVEKIT_URL,
          room,
          token: signed.token,
          identity,
          role,
          expiresAt: signed.expiresAt,
        });
        break;
      }

      case "avatar.select": {
        const targetId = msg.avatarId || DEFAULT_AVATAR;
        const b64 = msg.imageBase64
          ? compressBase64ForGpu(msg.imageBase64, targetId)
          : readAssetBase64ForGpu(targetId);
        if (b64) {
          // ALWAYS save desiredAvatar (even when GPU is offline!) so connecting/reconnecting GPU
          // binds the user's latest selected/uploaded portrait instead of reverting to default!
          const res = avatarClient.setDesiredAvatar(
            targetId,
            b64,
            msg.modelType ?? avatarClient.info.modelType
          );
          if (res.changed) {
            cachedIdleLoopPacket = null;
            // Mid-playback character switch: interrupt old GPU run & recover its undelivered PCM
            // as direct voice so ZERO old-character video frames leak during re-binding!
            const switchTs = Date.now();
            for (const [runId, turnId] of Array.from(activeTurnRunIds.entries())) {
              if ((avatarAudioChunksByRun.get(runId) ?? 0) > 0 && !renderCompleteSentRuns.has(runId)) {
                if (avatarClient.isConnected) {
                  avatarClient.sendInterrupt(runId, turnId);
                }
                degradeRunToDirectWithPcmRecovery(runId, turnId, "avatar_switched_mid_turn", switchTs);
              }
            }
          }
        }
        break;
      }

      case "avatar.retry_bind": {
        const sent = avatarClient.retryBind();
        if (!sent) {
          sendJson(ws, {
            type: "log",
            level: "warn",
            source: "avatar",
            message: avatarClient.isConnected ? "当前无待绑定角色或正在绑定中" : "GPU 尚未连接，请先连接渲染服务",
            ts: Date.now(),
          });
        }
        break;
      }

      case "avatar.connect": {
        avatarClient.connect(msg.url);
        break;
      }

      case "mic.state": {
        moss?.setMicState(msg.enabled);
        break;
      }

      case "video.state": {
        if (msg.enabled) activeVideoSources.add(msg.source);
        else activeVideoSources.delete(msg.source);
        moss?.setVideoState(msg.source, msg.enabled);
        break;
      }

      case "video.scene_meta": {
        moss?.updateVideoSceneMeta({
          sceneVersion: msg.sceneVersion,
          frameHash: msg.frameHash,
          source: msg.source,
          ts: msg.ts,
        });
        recordVideoSceneEvent({
          ts: msg.ts || Date.now(),
          source: msg.source,
          sceneVersion: msg.sceneVersion,
          frameHash: msg.frameHash,
          changed: msg.changed,
          keyFrame: msg.keyFrame,
          refreshBurst: msg.refreshBurst,
          captureSamples16k: msg.captureSamples16k,
        });
        break;
      }

      case "diagnostics.underrun": {
        captureUnderrunWindowSnapshot({
          runId: msg.runId,
          active: msg.active,
          durationMs: msg.durationMs,
          queuedMs: msg.queuedMs,
          ts: msg.ts || Date.now(),
        });
        break;
      }

      case "playback.chunk.completed": {
        if (renderMode === "vidu") break;
        sendMossChunkAck(msg.runId, msg.turnId, msg.chunkId, "browser");
        break;
      }

      case "playback.buffer": {
        browserQueuedMs = Math.max(0, Number(msg.queuedMs || 0));
        unconfirmedForwardedMs = 0;
        drainCreditAcks(msg.runId || undefined);
        break;
      }

      case "playback.completed": {
        if (renderMode === "vidu") break;
        sendMossPlaybackCompletedOnce(msg.runId, msg.turnId);
        break;
      }

      case "playback.stopped": {
        if (renderMode === "vidu") break;
        browserQueuedMs = 0;
        unconfirmedForwardedMs = 0;
        sendMossPlaybackStoppedOnce(msg.runId, msg.turnId, msg.playedAudioMs);
        break;
      }

      case "test.mock_audio": {
        const runId = `mock-run-${Date.now()}`;
        const turnId = `mock-turn-1`;
        ownedRuns.add(runId);
        activeTurnRunIds.set(runId, turnId);
        runAvatarEpoch.set(runId, avatarClient.currentAvatarEpoch);
        const pcm = generateTestTonePcm16(msg.durationSec ?? 2.4, 16000);
        const effMode = resolveEffectiveMode();
        upsertTurnSummary(runId, {
          turnId,
          startedTs: Date.now(),
          mode: effMode,
          firstMossAudioTs: Date.now(),
        });
        sendJson(ws, { type: "response.started", runId, turnId });
        sendJson(ws, {
          type: "transcript.output",
          text: "[Pipeline Self-Test] 正在验证 16kHz 音频分块 → 渲染端 → 原图贴回锁步播放器全链路...",
          done: true,
          runId,
          turnId,
        });
        if (renderMode === "vidu" && vidu?.isLive) {
          const pcm24k = resamplePcm16Mono(pcm, 16000, 24000);
          vidu.sendOutputText("大家好，正在验证微度实时口型与音画同步链路。");
          vidu.enqueuePcm(runId, turnId, "1", pcm24k);
          vidu.markTurnAudioDone(runId, turnId);
          sendJson(ws, { type: "response.audio.done", runId, turnId, renderComplete: false });
        } else if (renderMode === "avatar" && avatarClient.isReadyForDesiredAvatar) {
          avatarEndedRuns.set(runId, turnId);
          globalMossFirstAudioTsByRun.set(runId, Date.now());
          const stepBytes = 16000 * 2 * 0.32; // 320ms chunks
          let seq = 1;
          for (let off = 0; off < pcm.byteLength; off += stepBytes) {
            const slice = pcm.subarray(off, Math.min(pcm.byteLength, off + stepBytes));
            avatarClient.sendAudioChunk(runId, turnId, String(seq++), slice);
          }
          avatarClient.sendEndTurn(runId, turnId);
          sendJson(ws, { type: "response.audio.done", runId, turnId, renderComplete: false });
        } else {
          const pkt = encodeDirectAudioPacket(
            {
              runId,
              turnId,
              chunkId: "1",
              sampleRate: 16000,
              durationMs: pcm16DurationMs(pcm.byteLength, 16000),
            },
            pcm
          );
          ws.send(pkt);
          sendJson(ws, { type: "response.audio.done", runId, turnId, totalChunks: 1, renderComplete: true });
        }
        break;
      }

      case "ping": {
        sendJson(ws, { type: "pong", ts: msg.ts, serverTs: Date.now() });
        break;
      }
    }
  });

  ws.on("close", async () => {
    connectedClients.delete(ws);
    activeMossSessions.delete(ws);
    detachLocAvatar("ws_closed");
    locAvatarClientTransportByWs.delete(wsId);
    locAvatarClientLastLkErrorByWs.delete(wsId);
    resetSessionRunState();
    avatarClient.off("video_chunk", onAvatarVideoChunk);
    avatarClient.off("turn_done", onAvatarTurnDone);
    avatarClient.off("status", onAvatarStatusChange);
    await stopViduIfActive("ws_closed");
    if (moss) {
      activeLiveMossSessions.delete(moss);
      await moss.closeGracefully();
      moss = null;
    }
  });
});

// Graceful process shutdown: guarantee active Vidu sessions hang up so credits never leak!
const shutdownAll = async (sig: string) => {
  locAvatarLiveSayQueue.reset();
  const viduList = Array.from(activeViduSessions.values());
  activeViduSessions.clear();
  await Promise.allSettled([
    ...viduList.map((s) => s.stop(`gateway_${sig}`)),
    localRtmpRelay.stop(`gateway_${sig}`),
    locAvatarHub.shutdown(),
  ]);
  process.exit(0);
};
process.once("SIGINT", () => void shutdownAll("SIGINT"));
process.once("SIGTERM", () => void shutdownAll("SIGTERM"));

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[gateway] Momo Gateway listening on http://127.0.0.1:${PORT} (ws://127.0.0.1:${PORT}/ws)`);
  console.log(
    `[gateway] MOSS_MODEL=${DEFAULT_MODEL} | MOSS_KEY=${MOSS_API_KEY ? "configured" : "MISSING"} | VIDU_KEY=${viduApi.hasKey ? "configured" : "not-set"} (${DEFAULT_VIDU_MODEL}) | AVATAR_WS=${AVATAR_WS_URL}`
  );
  console.log(
    `[gateway] backends 1v1=${BRAIN_BACKEND_1V1} live=${BRAIN_BACKEND_LIVE} (default=${BRAIN_BACKEND_DEFAULT}) | LOCAVATAR_BRIDGE=${LOCAVATAR_BRIDGE_URL} (${LOCAVATAR_ENGINE}/${LOCAVATAR_LANGUAGE}) | TRANSPORT=${TRANSPORT}${TRANSPORT === "livekit" ? ` | LIVEKIT=${HAS_LIVEKIT ? `${LIVEKIT_URL} room=${LIVEKIT_ROOM}` : "MISSING"}` : ""} | API_TOKEN=${MOMO_API_TOKEN ? "configured" : "OPEN"}`
  );
  // Free background warm-up of Vidu credits & cloud avatars cache so first browser load is instant 200 OK
  if (viduApi.hasKey && !process.env.VIDU_HTTP_BASE && !process.env.VIDU_HTTP_BASE_URL) {
    void viduApi.getCredits().catch(() => {});
    void viduApi
      .listAvatars()
      .then((items) => {
        const first = items.find((a) => a.status === "success" && a.imageUri);
        if (first) return viduApi.fetchAvatarImage(first.id);
      })
      .catch(() => {});
  }
});
