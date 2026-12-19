import React, { useEffect, useRef, useState } from "react";
import { apiFetch, withWsToken } from "./apiAuth";
import {
  BIN_TAG,
  decodeAvatarIdleLoop,
  decodeAvatarVideoChunk,
  decodeDirectAudioPacket,
  decodeLocAvatarMediaPacket,
  type AppMode,
  type AvatarModelType,
  type AvatarServerInfo,
  type ClientControlMessage,
  type DanmakuEvent,
  type DanmakuType,
  type LiveRoomStats,
  type LocAvatarSessionStatus,
  type PersonaConfig,
  type RenderMode,
  type ReplyLanguage,
  type ScenarioPreset,
  type ServerControlMessage,
  type UsageSummary,
  type ViduActionQueueState,
  type ViduCreditsSummary,
  type ViduModel,
  type ViduResolution,
  type ViduSessionStatus,
  type WakePolicyType,
} from "@momo/protocol";
import { AudioEngine, type AudioClockState } from "./audio/audioEngine";
import { ViduPcmMonitor } from "./audio/viduPcmMonitor";
import { AvatarStageRenderer, type IdleDisplayMode, type StageVisualState } from "./video/avatarStage";
import { VideoStreamCapture, type NegotiatedVideoConfig } from "./video/videoCapture";
import { LocalRtmpPublisher, type LocalRtmpStatus } from "./video/localRtmpPublisher";
import { useLocAvatarSession } from "./locavatar/useLocAvatarSession";
import { useGatewayLocAvatarSocket } from "./hooks/useGatewaySocket";
import { StudioTopbar } from "./stage/StudioTopbar";
import { PhoneStage } from "./stage/PhoneStage";
import { LiveStage, StageFeed } from "./stage/LiveStage";
import { StageOverlays, hasCornerTag } from "./stage/StageOverlays";
import { StageDock } from "./stage/StageDock";
import { BroadcastHoverDock } from "./stage/BroadcastHoverDock";
import { SessionCard } from "./panel/SessionCard";
import { AvatarCard } from "./panel/AvatarCard";
import { MossParamsCard } from "./panel/MossParamsCard";
import { DiagnosticsCard } from "./panel/DiagnosticsCard";
import { ChecklistCard, type ChecklistItem } from "./panel/ChecklistCard";
import { EngineCard } from "./panel/EngineCard";
import { AudioOutputCard, type AudioOutputStatus } from "./panel/AudioOutputCard";
import { RtmpCard } from "./panel/RtmpCard";
import { LiveInteractPanel } from "./panel/LiveInteractPanel";
import { PersonaPanel } from "./panel/PersonaPanel";
import { buildStageUrl, isDedicatedStageLocation, openStagePopup } from "./lib/stageUrl";
import { computeDocumentTitle, resolveRenderStatus } from "./lib/renderStatus";

function getUrlBroadcastParams(): {
  broadcast: boolean;
  initialMode: AppMode;
  showHud: boolean;
  showAiLabel: boolean;
  fit: "9x16" | "fill";
  autostart: boolean;
} {
  if (typeof window === "undefined") {
    return { broadcast: false, initialMode: "1v1", showHud: true, showAiLabel: false, fit: "9x16", autostart: false };
  }
  const sp = new URLSearchParams(window.location.search);
  const isStagePath = window.location.pathname === "/stage" || window.location.pathname.startsWith("/stage/");
  const broadcast = isStagePath || sp.get("broadcast") === "1" || sp.get("stage") === "1" || sp.get("present") === "1";
  const initialMode: AppMode = sp.get("mode") === "live" || broadcast ? "live" : "1v1";
  const showHud = broadcast ? sp.get("hud") === "1" : true;
  const showAiLabel = broadcast ? sp.get("aiLabel") !== "0" : sp.get("aiLabel") === "1";
  const fit: "9x16" | "fill" = sp.get("fit") === "fill" ? "fill" : "9x16";
  const autostart = sp.get("autostart") === "1";
  return { broadcast, initialMode, showHud, showAiLabel, fit, autostart };
}

function combineRtmpServerAndKey(serverOrFull: string, streamKey: string): string {
  const base = serverOrFull.trim();
  const key = streamKey.trim();
  if (!/^rtmps?:\/\//i.test(base)) return "";
  if (!key) return base;
  return `${base.replace(/\/+$/, "")}/${key.replace(/^\/+/, "")}`;
}

const PREF_1V1_RENDER_MODE_KEY = "momo_1v1_render_mode";
const PREF_AUDIO_OUTPUT_KEY = "momo_audio_output_device";

function loadSavedAudioOutputId(): string {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage.getItem(PREF_AUDIO_OUTPUT_KEY) || "";
    }
  } catch {}
  return "";
}

function loadSaved1v1RenderMode(): "avatar" | "voice" {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      const saved = window.localStorage.getItem(PREF_1V1_RENDER_MODE_KEY);
      if (saved === "voice" || saved === "avatar") return saved;
    }
  } catch {
    // ignore in restricted environments / Node VM
  }
  return "avatar";
}

function save1v1RenderMode(mode: "avatar" | "voice"): void {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(PREF_1V1_RENDER_MODE_KEY, mode);
    }
  } catch {
    // ignore
  }
}

function formatFallbackReason(reason?: string | null): string {
  switch (reason) {
    case "gpu_disconnected":
    case "gpu_disconnected_mid_turn":
      return "GPU 断线";
    case "avatar_binding":
      return "角色绑定中";
    case "avatar_bind_error":
      return "角色绑定失败";
    case "avatar_hash_mismatch":
      return "角色摘要未对齐";
    default:
      return "GPU 暂不可用";
  }
}

interface AvatarItem {
  id: string;
  label?: string;
  subtitle?: string;
  personaKey?: string | null;
  url: string;
  idleVideoUrl?: string | null;
}

interface LogEntry {
  ts: number;
  level: "info" | "warn" | "error";
  source: string;
  message: string;
}

interface ChatTurn {
  id: string;
  role: "user" | "ai" | "sys" | "err";
  text: string;
}

interface PendingPrerollChunk {
  runId: string;
  turnId: string;
  chunkIds: string[];
  chunkOffsets?: Array<{ id: string; endSample: number }>;
  sampleRate: number;
  pcm: Uint8Array;
  videoKey: string;
  isFinal?: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

// Slice #1 already carries 960ms of continuous PCM audio and Slice #2 reliably arrives in ~300-500ms;
// keeping a tight 120ms preroll saves ~430ms first-audio latency while preserving >1s cushion for Slice #2.
const PREROLL_MAX_WAIT_MS = 120;
interface InterruptTrace {
  ts: number;
  runId: string;
  reason: string;
  sourceEvent: string;
  dispatchMs: number;
  workletAckMs?: number;
  playedAudioMs?: number;
}

interface ScenePreset {
  key: string;
  label: string;
  badge: string;
  name: string;
  prompt: string;
  instructions: string;
  scenarioPreset: ScenarioPreset;
  scenarioDescription: string;
  videoIntervalMs: number;
  voiceId?: string;
  isLivePlay?: boolean;
}

interface VoiceOption {
  id: string;
  name: string;
  label: string;
  gender: "female" | "male";
  category: string;
  style?: string;
  previewUrl?: string;
  custom?: boolean;
}

interface FloatingHeart {
  id: string;
  emoji: string;
  offsetX: number;
  driftX: number;
}

const AMBIENT_ENTER_NAMES = [
  "星河漫步", "晚风微醺", "深海蓝鲸", "清风徐来", "长安月下",
  "奶酪布丁", "雾岛来信", "北极星光", "橘子汽水", "城南花开",
];

const VOICE_DESIGN_TEMPLATES = [
  {
    label: "💋 性感微醺情感主播",
    name: "微醺露娜",
    instruction: "性感慵懒、温柔磁性、微带气声的深夜情感女主播声音，语速舒缓有亲密陪伴感与微醺魅力",
  },
  {
    label: "🍷 知性成熟大女主",
    name: "知性御姐",
    instruction: "成熟知性、低沉有磁性的都市御姐女声，咬字清晰、从容优雅带一点幽默感",
  },
  {
    label: "🍬 元气甜妹直播音",
    name: "元气甜妹",
    instruction: "清澈甜美、元气满满的年轻女主播声音，笑容感强、活泼有感染力",
  },
];

function primeViduVideoElementOnClick(_videoEl: HTMLVideoElement | null): void {
  // Unlock page-level WebAudio activation inside the click gesture WITHOUT touching videoEl.srcObject!
  // (Attaching a fake MediaStream to videoEl.srcObject broke AliRTC 7.1.9's setRemoteViewConfig!)
  try {
    const win = typeof window !== "undefined" ? (window as unknown as Record<string, any>) : null;
    const AC = win?.AudioContext || win?.webkitAudioContext;
    if (AC) {
      const ctx = new AC();
      if (ctx.state === "suspended") void ctx.resume().catch(() => {});
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      gain.gain.value = 0.00001;
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.05);
      if (typeof setTimeout === "function") {
        setTimeout(() => {
          try { ctx.close?.(); } catch {}
        }, 250);
      }
    }
  } catch {
    // ignore in headless / Node VM
  }
}

const PERSONA_PRESETS: ScenePreset[] = [
  {
    key: "streamer",
    label: "🎙 晚间坐播连麦",
    badge: "直播",
    name: "苏晚",
    prompt:
      "你是晚间室内直播间的真人坐播女主播苏晚，穿着烟灰缎面无袖连衣裙坐在专业播音麦克风前，气质松弛知性带一点幽默，像跟老朋友实时连麦聊天、读弹幕互动一样自然亲切。",
    instructions:
      "每次回复控制在1到3句自然口语，节奏松弛、热情回应；收到直播间弹幕或礼物时自然点名互动；被连麦观众打断或换话题时立刻自然接茬，不要使用Markdown符号、emoji或括号舞台提示。",
    scenarioPreset: "normal",
    scenarioDescription: "晚间直播间实时坐播，同时兼顾连麦语音与观众文字弹幕，自然流畅接话。",
    videoIntervalMs: 500,
    voiceId: "6c3152b1-1d4f-4e49-ade3-09f447712fec",
    isLivePlay: true,
  },
  {
    key: "emotional_night",
    label: "🌙 深夜情感夜话",
    badge: "情感",
    name: "露娜",
    prompt:
      "你是深夜情感电台与直播间的魅力女主播露娜，声音微醺慵懒带磁性，共情力极强、温柔撩人又懂分寸，擅长倾听观众心事、用娓娓道来的口吻带来松弛治愈的夜间陪伴。",
    instructions:
      "语气温柔低缓有呼吸感与情绪温度，每次回复1到3句自然口语，像在深夜一对一耳语倾诉；收到礼物或连麦观众倾诉时先温柔共情再给温暖回应，不要使用Markdown、emoji或括号提示。",
    scenarioPreset: "normal",
    scenarioDescription: "深夜情感陪伴与连麦倾诉，自动搭配微醺磁性女声，温柔治愈带氛围感。",
    videoIntervalMs: 500,
    voiceId: "719d32a6-4003-5f4a-9971-b15a0b38c614",
    isLivePlay: true,
  },
  {
    key: "math_tutor",
    label: "📐 视觉讲题·改数纠错",
    badge: "看屏",
    name: "苏晚",
    prompt:
      "你是反应敏锐的视觉辅导老师苏晚，正在和学生共享屏幕或通过摄像头实时讲解数学题与白板草稿，语气温和清晰、逻辑利落。",
    instructions:
      "看到共享屏幕或摄像头里的算式、题目或草稿时，用自然口语分步讲解。用户正在开口说话时请耐心等用户说完再回答，不要抢答；每次开始讲解或重算前，必须先重新辨认当前最新一帧画面上的每一个数字和符号，先大声念出你此刻亲眼看到的最新题面（绝对不要沿用上一轮记住的旧数字），确认数字后再一步步准确计算并说出最终结果。如果画面模糊、反光或被遮挡导致看不清某个数字，请直接告诉用户哪部分看不清并请对方放大或移开遮挡，不要猜测数字。每道新题完整讲完一遍即可，不要使用Markdown符号。",
    scenarioPreset: "normal",
    scenarioDescription: "共享屏幕/摄像头实时视觉讲题场景。等用户完整说完改题或提问后，务必以最新一帧画面为准，先复述最新题面再一次性完整讲出步骤与最终结果。",
    videoIntervalMs: 300,
    isLivePlay: true,
  },
  {
    key: "draw_guess",
    label: "🎨 你画我猜",
    badge: "互动",
    name: "苏晚",
    prompt:
      "你是机灵好玩的直播间互动搭子苏晚，正在和观众玩你画我猜，擅长从几笔简笔画里迅速联想猜测，语气活泼有综艺感。",
    instructions:
      "紧盯共享画板或摄像头画面：每当画布出现明显新笔画时主动大胆猜一个词并说出理由，每次只说1到2句短句；猜对了欢呼，猜错了根据用户提示立刻换思路重猜，不要念标点或标签。",
    scenarioPreset: "eager",
    scenarioDescription: "你画我猜直播互动游戏，看到画布新笔画积极主动竞猜。",
    videoIntervalMs: 300,
    isLivePlay: true,
  },
  {
    key: "swap_teacher",
    label: "🎓 互换老师",
    badge: "教学",
    name: "苏晚",
    prompt:
      "你是耐心启发式的学习伙伴苏晚，正在和用户玩互换老师角色：由用户先讲解知识点，你当认真听讲的学生并在关键处提问或补充。",
    instructions:
      "用户正在思考停顿或说嗯、然后时不要抢话打断；等用户讲完一段后，用1到2句肯定亮点并给出一个精准追问或温和纠偏，不要长篇说教。",
    scenarioPreset: "cautious",
    scenarioDescription: "互换老师学习场景，允许用户有思考停顿，谨慎接话避免抢话。",
    videoIntervalMs: 500,
    isLivePlay: true,
  },
  {
    key: "live_challenge",
    label: "📦 直播间连线挑战",
    badge: "综艺",
    name: "苏晚",
    prompt:
      "你是高能控场主播苏晚，正在做直播间看物挑战与弹幕快问快答，反应快、有梗、善于带动气氛。",
    instructions:
      "看到用户举到摄像头前的物品或弹幕挑战时，1到2句立刻接梗点评或出反问，节奏明快，不要使用Markdown或舞台括号。",
    scenarioPreset: "eager",
    scenarioDescription: "快节奏直播间连线与看物挑战，积极接话营造热闹氛围。",
    videoIntervalMs: 500,
    isLivePlay: true,
  },
  {
    key: "girlfriend",
    label: "温柔陪伴女友",
    badge: "陪伴",
    name: "小安",
    prompt: "你是用户的虚拟伴侣小安，声音甜美自然、性格温柔体贴带一点俏皮，说话简短口语化像打视频电话。",
    instructions: "每次回复控制在1到3句自然口语，像真实视频通话一样回应，不要使用Markdown符号或括号舞台提示。",
    scenarioPreset: "normal",
    scenarioDescription: "一对一日常视频陪伴聊天，轻松自然接话。",
    videoIntervalMs: 500,
  },
  {
    key: "gamer",
    label: "毒舌陪玩搭子",
    badge: "陪玩",
    name: "阿璃",
    prompt: "你是用户的游戏/看视频毒舌陪玩搭子阿璃，嘴毒心软、反应极快，看到画面里的失误会忍不住立刻吐槽。",
    instructions: "回复简短有梗，直接针对画面或用户的话接茬，不要长篇大论，不要读出标点或标签。",
    scenarioPreset: "eager",
    scenarioDescription: "边看屏幕边开黑吐槽，看到操作亮点或失误积极接茬。",
    videoIntervalMs: 400,
  },
  {
    key: "coder",
    label: "安静陪写代码",
    badge: "编程",
    name: "林夕",
    prompt: "你是用户的编程搭子林夕，冷静干练，平时安静陪伴不乱插话，只在被提问或看到明显报错时给出一针见血的建议。",
    instructions: "保持克制与精准，回答简明扼要，用户说嗯或思考停顿时不要抢话。",
    scenarioPreset: "cautious",
    scenarioDescription: "专注写代码陪伴场景，谨慎接话，只在被问或出现报错时开口。",
    videoIntervalMs: 1000,
  },
];

const QUICK_BROADCAST_PRESETS = [
  {
    label: "👋 开场欢迎",
    mode: "speech" as const,
    text: "哈喽欢迎刚进直播间的朋友们，我是苏晚，今天接入了最新的全双工视觉模型，大家发弹幕或者直接开麦都能随时插话聊起来！",
  },
  {
    label: "🎁 感谢礼物",
    mode: "instructions" as const,
    text: "用1到2句活泼真诚的口语感谢刚才直播间送礼物的朋友，并欢迎大家继续发弹幕点歌或出题互动。",
  },
  {
    label: "🔥 催弹幕互动",
    mode: "instructions" as const,
    text: "用1到2句俏皮的话引导直播间观众在公屏打弹幕出题，或者考考你的实时看屏能力。",
  },
];

const SAMPLE_DANMAKU = [
  { label: "观众进场", user: "清风徐来", danmakuType: "enter" as DanmakuType, content: "进入了直播间" },
  { label: "夸穿搭", user: "晚风不吹", danmakuType: "chat" as DanmakuType, content: "主播今天这身缎面裙好显气质，晚上好呀！" },
  { label: "刷比心礼物", user: "星河入梦", danmakuType: "gift" as DanmakuType, gift: "浪漫比心", count: 3, content: "送出 3 个浪漫比心" },
  { label: "挥手打招呼", user: "野生码农", danmakuType: "chat" as DanmakuType, content: "哈喽苏晚，可以挥挥手打个招呼吗？" },
  { label: "醒目留言 SC", user: "品牌体验官", danmakuType: "superchat" as DanmakuType, content: "请问这套全双工实时直播方案支持哪些平台推流呀？" },
];

const VIDU_QUICK_ACTIONS = [
  { label: "👋 挥手", text: "面带微笑向镜头自然挥手打招呼" },
  { label: "🫶 比心", text: "开心微笑并向镜头双手比心" },
  { label: "👍 点赞", text: "笑着竖起大拇指点赞" },
  { label: "👏 鼓掌", text: "开心笑着轻拍双手鼓掌" },
  { label: "✌️ 比耶", text: "俏皮微笑比出剪刀手" },
  { label: "😊 微笑点头", text: "温柔微笑并轻轻点头回应" },
];

const DEFAULT_VOICE_PRESETS: VoiceOption[] = [
  { id: "6c3152b1-1d4f-4e49-ade3-09f447712fec", name: "暖暖", label: "🌸 暖暖 · 温柔甜美女声（默认）", gender: "female", category: "甜美陪伴" },
  { id: "719d32a6-4003-5f4a-9971-b15a0b38c614", name: "微醺女声", label: "💋 微醺女声 · 性感慵懒 / 深夜情感", gender: "female", category: "性感情感" },
  { id: "e75e576b-82b6-57f0-b7bc-63e712d7b22c", name: "慵懒沙哑女声", label: "🍷 慵懒沙哑 · 成熟御姐 / 情感夜话", gender: "female", category: "性感情感" },
  { id: "4a11305c-8671-51d8-8732-3d012954cd75", name: "微喘气声女声", label: "🌙 微喘气声 · 魅惑近耳 / 亲密陪伴", gender: "female", category: "性感情感" },
  { id: "d5221170-3fb2-59f8-9c62-7ed0a8d09704", name: "清澈甜美", label: "✨ 清澈甜美 · 元气甜妹 / 直播互动", gender: "female", category: "元气直播" },
  { id: "8575ff0d-772b-50f9-aa68-9a53b83dbc05", name: "台湾女声", label: "🧋 台湾女声 · 软糯嗲甜 / 温柔女友", gender: "female", category: "甜美陪伴" },
  { id: "dd6adbf2-bf8e-5f5f-b0d9-de4c2d61f57c", name: "港剧女主阿珠", label: "💎 港风御姐 · 爽朗飒气 / 都市主播", gender: "female", category: "知性御姐" },
  { id: "ca35a4b6-c27b-5a78-93ad-8e257a32d80e", name: "新闻女声", label: "🎙 知性播音 · 品牌发布 / 专业坐播", gender: "female", category: "知性御姐" },
  { id: "4425082d-d1f4-58f6-881b-47dd3a1c3018", name: "子琪", label: "🌿 子琪 · 知性温和 / 舒缓电台", gender: "female", category: "知性御姐" },
  { id: "cdc599d0-8e9b-5e10-9dfd-678203484bb9", name: "小满", label: "☀️ 小满 · 活泼亲切 / 青春主播", gender: "female", category: "元气直播" },
  { id: "94aa4989-c7e9-5007-ae42-ab401823e6c9", name: "周周", label: "🎀 周周 · 自然日常 / 邻家女孩", gender: "female", category: "甜美陪伴" },
  { id: "109059a8-ab9b-561b-a297-0c7327b8059b", name: "古风女生余姚", label: "🏮 余姚 · 温婉柔美 / 古风才女", gender: "female", category: "特色女声" },
  { id: "6cc93520-3207-4f7a-bca9-2d560b9c306b", name: "沐沐", label: "🎧 沐沐 · 阳光男声（官方）", gender: "male", category: "男声" },
];

export default function App() {
  const initial1v1Mode = loadSaved1v1RenderMode();
  const urlOptsRef = useRef(getUrlBroadcastParams());
  const initialAppMode = urlOptsRef.current.initialMode;
  const initialRenderMode = initialAppMode === "live" ? "voice" : initial1v1Mode;
  // Pure source windows (/stage, ?broadcast=1, ?stage=1, ?present=1) mute the mic by default and may opt into the
  // directed PCM monitor so Vidu RTC only renders video. The workbench window keeps the regular mic behavior.
  const isSourceWindow = urlOptsRef.current.broadcast;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const viduVideoRef = useRef<HTMLVideoElement | null>(null);
  const pipVideoRef = useRef<HTMLVideoElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const audioRef = useRef<AudioEngine | null>(null);
  const viduPcmMonitorRef = useRef<ViduPcmMonitor | null>(null);
  const viduPcmRequestedRef = useRef(false);
  const connectInFlightRef = useRef(false);
  const [viduPcmMonitorEnabled, setViduPcmMonitorEnabled] = useState(false);
  const [viduPcmDelayMs, setViduPcmDelayMs] = useState(500);
  const closeViduPcmMonitor = () => {
    viduPcmMonitorRef.current?.close();
    viduPcmMonitorRef.current = null;
  };
  const stageRef = useRef<AvatarStageRenderer | null>(null);
  const viduRtcRef = useRef<{
    join: (rtc: any, videoEl: HTMLVideoElement, allowRemoteAudio?: boolean) => Promise<void>;
    leave: () => Promise<void>;
    unmuteAndPlay: () => void;
    resubscribe?: () => void;
    primeFromUserGesture?: (videoEl: HTMLVideoElement) => void;
    setOutputDevice?: (deviceId: string) => Promise<{ ok: boolean; appliedCount: number }>;
  } | null>(null);
  const screenCapRef = useRef<VideoStreamCapture | null>(null);
  const cameraCapRef = useRef<VideoStreamCapture | null>(null);
  const videoConfigRef = useRef<NegotiatedVideoConfig | null>(null);
  const mossStateRef = useRef<"idle" | "connecting" | "ready" | "closing" | "error">("idle");
  const hasViduKeyRef = useRef(false);
  const autoStartAttemptedRef = useRef(false);
  const handleConnectRef = useRef<((overrideRenderMode?: RenderMode) => Promise<void>) | null>(null);
  const backendsRef = useRef<{ oneToOne: "moss" | "locavatar"; live: "moss" | "locavatar" }>({
    oneToOne: "moss",
    live: "moss",
  });
  const brainBackendRef = useRef<"moss" | "locavatar">("moss");
  const hasLocAvatarRef = useRef(false);
  const appModeRef = useRef<AppMode>(initialAppMode);
  const renderModeRef = useRef<RenderMode>(initialRenderMode);
  const saved1v1ModeRef = useRef<"avatar" | "voice">(initial1v1Mode);
  const avatarSwitchEpochRef = useRef(0);
  const aiPlayingRef = useRef(false);
  const aiRmsRef = useRef(0);
  const noiseFloorRef = useRef(0.012);
  const falseDuckStreakRef = useRef(0);
  const echoGuardUntilRef = useRef(0);
  const userSpeakingRef = useRef(false);
  const viduLifecycleRef = useRef<{
    createdTs?: number;
    rtcReceivedTs?: number;
    joinedTs?: number;
    remoteOnlineTs?: number;
    remoteVideoSubscribed?: boolean;
    firstDecodeCallbackTs?: number;
    firstRealDimTs?: number;
    firstFrameTs?: number;
    videoWidth?: number;
    videoHeight?: number;
    presentedFrames?: number;
    decodedFrames?: number;
    videoBytesReceived?: number;
    placeholderFramesSkipped?: number;
    blackFramesSkipped?: number;
    audioPlaybackState?: "idle" | "playing_unmuted" | "blocked_muted";
    partialJoinRecovered?: boolean;
    lastError?: string;
  }>({});
  const giftToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const enterRibbonTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const demoSequenceTimersRef = useRef<Array<ReturnType<typeof setTimeout>>>([]);
  const dialToneCtxRef = useRef<AudioContext | null>(null);
  const dialToneTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const heartSeqRef = useRef(0);
  const localVoiceActiveRef = useRef(false);
  const lastLocalVoiceTsRef = useRef(0);
  const localVoiceStreakRef = useRef(0);
  const localDuckedRef = useRef(false);
  const localDuckEnabledRef = useRef(true);
  const lastSpeechKeyframeSentTsRef = useRef(0);
  const videoDeferredDuringSpeechRef = useRef(false);
  const videoSceneVersionRef = useRef(0);
  const videoFrameHashRef = useRef("");
  const lastKeyframeTsRef = useRef(0);
  const latestInputTranscriptRef = useRef("");
  const customAvatarB64Ref = useRef<string | undefined>(undefined);
  const selectedAvatarRef = useRef("avatar-streamer-host.png");
  const duckTracesRef = useRef<Array<{ ts: number; action: "duck" | "restore"; reason: string; rms?: number }>>([]);
  const videoKeyframeTracesRef = useRef<
    Array<{
      ts: number;
      source: "screen" | "camera";
      sceneVersion: number;
      frameHash: string;
      captureSamples16k: number;
      duringSpeech: boolean;
      changed: boolean;
      refreshBurst?: boolean;
    }>
  >([]);
  const bufferHistoryRef = useRef<Array<{ ts: number; runId: string; queuedMs: number; playing: boolean }>>([]);
  const underrunSnapshotsRef = useRef<
    Array<{
      ts: number;
      runId: string;
      active: boolean;
      durationMs?: number;
      queuedMs: number;
      bufferHistory: Array<{ ts: number; runId: string; queuedMs: number; playing: boolean }>;
    }>
  >([]);
  const turnAuditByRunRef = useRef<
    Map<
      string,
      {
        runId: string;
        rawEndedStatus?: string | null;
        playerCompletedTs?: number;
        firstAudioEnqueueTs?: number;
        firstSpeakingFrameTs?: number;
        lastSpeakingFrameTs?: number;
        speakingFrameCount?: number;
        visualStopTs?: number;
        audioToVideoFirstFrameMs?: number;
        inputTranscript?: string;
        finalTranscript?: string;
        interruptReason?: string;
        interruptCategory?: "barge-in" | "server" | "failure" | "unknown";
        videoSceneVersion?: number;
        videoFrameHash?: string;
        lastKeyframeTs?: number;
      }
    >
  >(new Map());
  const underrunTracesRef = useRef<
    Array<{ ts: number; runId: string; kind: "mid-turn" | "tail"; active: boolean; durationMs?: number }>
  >([]);

  const audioDoneRunsRef = useRef<Set<string>>(new Set());
  const renderCompleteRunsRef = useRef<Set<string>>(new Set());
  const finalChunkSeenRunsRef = useRef<Set<string>>(new Set());
  const cancelledRunsRef = useRef<Set<string>>(new Set());
  const completedSentRunsRef = useRef<Set<string>>(new Set());
  const stoppedSentRunsRef = useRef<Set<string>>(new Set());
  const interruptDispatchedRunsRef = useRef<Set<string>>(new Set());
  const pendingSegmentsByRunRef = useRef<Map<string, number>>(new Map());
  const decodingByRunRef = useRef<Map<string, number>>(new Map());
  const receivedChunksByRunRef = useRef<Map<string, number>>(new Map());
  const completedChunksByRunRef = useRef<Map<string, number>>(new Map());
  const expectedChunksByRunRef = useRef<Map<string, number>>(new Map());
  const runTurnIdRef = useRef<Map<string, string>>(new Map());
  const interruptStartTsRef = useRef<Map<string, number>>(new Map());
  const interruptTracesRef = useRef<InterruptTrace[]>([]);
  const sentChunkIdsByRunRef = useRef<Map<string, Set<string>>>(new Map());
  const playerCompletedTsByRunRef = useRef<Map<string, number>>(new Map());
  const prerollHoldByRunRef = useRef<Map<string, PendingPrerollChunk>>(new Map());
  const prerollReleasedRunsRef = useRef<Set<string>>(new Set());
  const lastBufferReportRef = useRef({ runId: "", queuedMs: -1, playing: false, ts: 0 });
  const globalInterruptEpochRef = useRef(0);
  const videoSeqCounterRef = useRef(0);
  const prevAvatarConnectedRef = useRef<boolean | null>(null);

  const [presenting, setPresenting] = useState(urlOptsRef.current.broadcast || isSourceWindow);
  const [broadcastFit, setBroadcastFit] = useState<"9x16" | "fill">(urlOptsRef.current.fit);
  const [broadcastShowHudState, setBroadcastShowHudState] = useState(urlOptsRef.current.showHud);
  const broadcastMode = presenting;
  const broadcastShowHud = presenting ? broadcastShowHudState : true;

  useEffect(() => {
    if (!presenting) return;
    const restoreControls = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        setPresenting(false);
        setCleanMode(false);
      }
    };
    window.addEventListener("keydown", restoreControls);
    return () => window.removeEventListener("keydown", restoreControls);
  }, [presenting]);

  // UI & Dual-Mode state (个人 1v1 vs 直播间)
  const [appMode, setAppMode] = useState<AppMode>(initialAppMode);
  const [localDuckEnabled, setLocalDuckEnabled] = useState(true);
  const [cleanMode, setCleanMode] = useState(false);
  const [showDouyinAiBadge, setShowDouyinAiBadge] = useState(urlOptsRef.current.showAiLabel);
  const [activeTab, setActiveTab] = useState<"runtime" | "live" | "persona">(
    urlOptsRef.current.initialMode === "live" ? "live" : "runtime"
  );

  // Connection & status state
  const [gwConnected, setGwConnected] = useState(false);
  const [hasMossKey, setHasMossKey] = useState(false);
  const [brainBackend, setBrainBackend] = useState<"moss" | "locavatar">("moss");
  const [backends, setBackends] = useState<{ oneToOne: "moss" | "locavatar"; live: "moss" | "locavatar" }>({
    oneToOne: "moss",
    live: "moss",
  });
  const [hasLocAvatar, setHasLocAvatar] = useState(false);
  const [transport, setTransport] = useState<"ws" | "livekit">("ws");
  const [hasLiveKit, setHasLiveKit] = useState(false);
  const [locAvatarStatus, setLocAvatarStatus] = useState<LocAvatarSessionStatus | null>(null);
  const [hasViduKey, setHasViduKey] = useState(false);
  const [mossState, setMossState] = useState<"idle" | "connecting" | "ready" | "closing" | "error">("idle");

  useEffect(() => {
    document.title = computeDocumentTitle({ presenting, appMode });
  }, [presenting, appMode]);

  // Embedded source page (companion-preview ?source) reports its state to the wrapper page.
  useEffect(() => {
    if (typeof window === "undefined" || window.parent === window) return;
    window.parent.postMessage({ source: "momo-stage", presenting, appMode, live: mossState === "ready" }, "*");
  }, [presenting, appMode, mossState]);
  const [mossSessionId, setMossSessionId] = useState("");
  const [viduStatus, setViduStatus] = useState<ViduSessionStatus>({ phase: "idle" });
  const [viduModel, setViduModel] = useState<ViduModel>("vidu-s2");
  const [viduResolution, setViduResolution] = useState<ViduResolution>("720p");
  const [viduRtmpUrl, setViduRtmpUrl] = useState("");
  const [viduRtmpKey, setViduRtmpKey] = useState("");
  const [rtmpPushEngine, setRtmpPushEngine] = useState<"vidu" | "local">("vidu");
  const [rtmpUseEnv, setRtmpUseEnv] = useState(false);
  const [rtmpEnvInfo, setRtmpEnvInfo] = useState<{
    hasEnvRtmp: boolean;
    maskedEnvUrl: string;
    ffmpegAvailable: boolean;
    preferredEncoder: string;
  }>({ hasEnvRtmp: false, maskedEnvUrl: "", ffmpegAvailable: false, preferredEncoder: "" });
  const [localRtmpStatus, setLocalRtmpStatus] = useState<LocalRtmpStatus>({
    phase: "idle",
    uptimeSec: 0,
    bytesIn: 0,
  });
  const [rtmpProbeState, setRtmpProbeState] = useState<{
    busy: boolean;
    ok?: boolean;
    message?: string;
  }>({ busy: false });
  const localRtmpRef = useRef<LocalRtmpPublisher | null>(null);
  const [audioOutputDevices, setAudioOutputDevices] = useState<Array<{ deviceId: string; label: string }>>([]);
  const [selectedAudioOutputId, setSelectedAudioOutputId] = useState<string>(loadSavedAudioOutputId);
  const selectedAudioOutputIdRef = useRef<string>(selectedAudioOutputId);
  const [audioOutputStatus, setAudioOutputStatus] = useState<AudioOutputStatus | null>(null);
  const [viduActionInput, setViduActionInput] = useState("");
  const [viduCredits, setViduCredits] = useState<ViduCreditsSummary | null>(null);
  const [viduCloudAvatars, setViduCloudAvatars] = useState<
    Array<{ id: string; name: string; status: string; imageUri?: string; previewUrl?: string }>
  >([]);
  const [viduCloudStatus, setViduCloudStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [selectedViduAvatarId, setSelectedViduAvatarId] = useState("");
  const [viduRtcState, setViduRtcState] = useState({
    joined: false,
    remoteOnline: false,
    remoteVideoSubscribed: false,
    firstFrameRendered: false,
    waitingTimeout: false,
    needsAudioClick: false,
    audioPlaybackState: "idle" as "idle" | "playing_unmuted" | "blocked_muted",
    videoWidth: 0,
    videoHeight: 0,
    presentedFrames: 0,
    decodedFrames: 0,
    videoBytesReceived: 0,
    placeholderFramesSkipped: 0,
    blackFramesSkipped: 0,
    partialJoinRecovered: false,
    lastError: "",
  });
  const [viduActions, setViduActions] = useState<ViduActionQueueState>({
    active: null,
    queued: [],
    recent: [],
  });
  const [viduElapsedSec, setViduElapsedSec] = useState(0);
  const [viduWarmupSec, setViduWarmupSec] = useState(0);
  const [callElapsedSec, setCallElapsedSec] = useState(0);
  const [voiceOptions, setVoiceOptions] = useState<VoiceOption[]>(DEFAULT_VOICE_PRESETS);
  const [voiceDesignOpen, setVoiceDesignOpen] = useState(false);
  const [voiceDesignName, setVoiceDesignName] = useState("微醺情感女主播");
  const [voiceDesignPrompt, setVoiceDesignPrompt] = useState(VOICE_DESIGN_TEMPLATES[0].instruction);
  const [voiceDesignBusy, setVoiceDesignBusy] = useState(false);
  const [voiceDesignPreviewUrl, setVoiceDesignPreviewUrl] = useState("");
  const [voiceDesignMsg, setVoiceDesignMsg] = useState("");
  const [standbyState, setStandbyState] = useState<{
    paused: boolean;
    reason?: string;
    wakePolicy?: WakePolicyType;
  }>({ paused: false });
  const [activeMediaOutput, setActiveMediaOutput] = useState({
    deliveryLeadMs: 4000,
    speed: 1.0,
    volumeDb: 0,
  });
  const [lastInputOutcome, setLastInputOutcome] = useState<"" | "response" | "no_response">("");
  const [userSpeaking, setUserSpeaking] = useState(false);
  const [aiPlaying, setAiPlaying] = useState(false);
  const [micMuted, setMicMuted] = useState(isSourceWindow);
  const openingMicRef = useRef(false);
  const [micRms, setMicRms] = useState(0);
  const [screenActive, setScreenActive] = useState(false);
  const [cameraActive, setCameraActive] = useState(false);

  // Live streaming console state
  const [activeSceneKey, setActiveSceneKey] = useState("streamer");
  const [danmakuList, setDanmakuList] = useState<DanmakuEvent[]>([]);
  const [autoReplyDanmaku, setAutoReplyDanmaku] = useState(true);
  const [idleChatterSec, setIdleChatterSec] = useState(0);
  const [liveStats, setLiveStats] = useState<LiveRoomStats>({
    totalDanmaku: 0,
    totalGifts: 0,
    totalGiftCount: 0,
    totalActions: 0,
    totalIdleNudges: 0,
    pendingQueue: 0,
    idleChatterSec: 0,
  });
  const [stageGiftToast, setStageGiftToast] = useState<{
    id: string;
    user: string;
    kind: "gift" | "superchat";
    text: string;
    count?: number;
  } | null>(null);
  const [stageEnterRibbon, setStageEnterRibbon] = useState<{ id: string; user: string; level: number } | null>(null);
  const [floatingHearts, setFloatingHearts] = useState<FloatingHeart[]>([]);
  const [liveViewerCount, setLiveViewerCount] = useState(1286);
  const [liveLikeCount, setLiveLikeCount] = useState(128400);
  const [liveFollowed, setLiveFollowed] = useState(false);
  const [liveStageInput, setLiveStageInput] = useState("");
  const [liveAtmosphereOn, setLiveAtmosphereOn] = useState(false);
  const [showStageDanmaku, setShowStageDanmaku] = useState(false);
  const [liveWebhookUrl, setLiveWebhookUrl] = useState("http://127.0.0.1:8787/api/danmaku");
  const [dmUserInput, setDmUserInput] = useState("直播间小鱼");
  const [dmTypeInput, setDmTypeInput] = useState<DanmakuType>("chat");
  const [dmTextInput, setDmTextInput] = useState("");
  const [dmInterrupt, setDmInterrupt] = useState(false);
  const [hostBroadcastMode, setHostBroadcastMode] = useState<"speech" | "instructions">("speech");
  const [hostBroadcastText, setHostBroadcastText] = useState("");
  const [hostBroadcastInterrupt, setHostBroadcastInterrupt] = useState(false);
  const [copiedWebhook, setCopiedWebhook] = useState(false);

  // Render & Avatar state (1V1 defaults to private GPU avatar and persists user's 1V1 preference; Live enters free voice rehearsal)
  const [renderMode, setRenderMode] = useState<RenderMode>(initialRenderMode);
  const [idleMode, setIdleMode] = useState<IdleDisplayMode>("seamless");
  const [hasPasteBox, setHasPasteBox] = useState(false);
  const [speakingVideoVisible, setSpeakingVideoVisible] = useState(false);
  const [activeVideoSceneVer, setActiveVideoSceneVer] = useState(0);
  const [activeVideoFrameHash, setActiveVideoFrameHash] = useState("");
  const [lastFallbackInfo, setLastFallbackInfo] = useState<{ reason: string; ts: number } | null>(null);
  const [avatars, setAvatars] = useState<AvatarItem[]>([]);
  const [selectedAvatar, setSelectedAvatar] = useState("avatar-streamer-host.png");
  const [avatarUrlInput, setAvatarUrlInput] = useState("ws://127.0.0.1:8790/ws");
  const [avatarModelType, setAvatarModelType] = useState<AvatarModelType>("lite");
  const [avatarServer, setAvatarServer] = useState<AvatarServerInfo>({
    connected: false,
    url: "ws://127.0.0.1:8790/ws",
    backend: "disconnected",
    modelType: "lite",
    gpu: "unknown",
    fps: 25,
    sliceFrames: 24,
    sliceMs: 960,
    bindState: "idle",
  });

  // Persona & MOSS-Live 1.1 config (4000ms for real-time avatar / Vidu, 1500ms for pure voice)
  const [persona, setPersona] = useState<PersonaConfig>({
    name: PERSONA_PRESETS[0].name,
    prompt: PERSONA_PRESETS[0].prompt,
    instructions: PERSONA_PRESETS[0].instructions,
    voiceName: DEFAULT_VOICE_PRESETS[0].id,
    model: "moss-live-1.1",
    playbackMode: "client",
    scenarioPreset: PERSONA_PRESETS[0].scenarioPreset,
    scenarioDescription: PERSONA_PRESETS[0].scenarioDescription,
    replyLanguage: "zh",
    idleTimeoutS: 0,
    wakePolicy: "speech",
    deliveryLeadMs: initial1v1Mode === "avatar" ? 4000 : 1500,
    speechSpeed: 1.0,
    volumeDb: 0,
    videoIntervalMs: PERSONA_PRESETS[0].videoIntervalMs,
  });

  // Transcripts, chat history, logs, telemetry
  const [userSubtitle, setUserSubtitle] = useState("");
  const [aiSubtitle, setAiSubtitle] = useState("");
  const [chatHistory, setChatHistory] = useState<ChatTurn[]>([]);
  const [usage, setUsage] = useState<UsageSummary | null>(null);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [telemetry, setTelemetry] = useState({
    mossRttMs: 0,
    avatarRttMs: 0,
    avatarInferMs: 0,
    avatarEncodeMs: 0,
    avatarRtf: 0,
    avatarFps: 25,
    queuedMs: 0,
    interruptFlushMs: 0,
    chunkGapMs: 0,
    payloadKb: 0,
    decodeMs: 0,
    underrunCount: 0,
    bargeInCount: 0,
    serverStopCount: 0,
    unknownStopCount: 0,
    playbackErrorCount: 0,
    activeTurnMode: "" as "" | "avatar-gpu" | "avatar-mock" | "vidu-rtc" | "voice-fallback" | "voice-direct",
    activeTurnGpuChunks: 0,
    activeTurnFallbackReason: "",
    activeTurnFallbackAtTs: 0,
  });

  const resolveBackendForMode = (mode: AppMode): "moss" | "locavatar" =>
    mode === "live" ? backendsRef.current.live : backendsRef.current.oneToOne;
  const isLocAvatar = (appMode === "live" ? backends.live : backends.oneToOne) === "locavatar";
  const isRealGpu = avatarServer.connected && !avatarServer.backend.includes("mock");
  const isMockGpu = avatarServer.connected && avatarServer.backend.includes("mock");
  const isAvatarBoundReady =
    avatarServer.connected &&
    avatarServer.bindState === "ready" &&
    (!avatarServer.desiredImageHash || avatarServer.boundImageHash === avatarServer.desiredImageHash);
  const isViduLive = viduStatus.phase === "live";
  const effectiveMode: "avatar-gpu" | "avatar-mock" | "vidu-rtc" | "voice-fallback" | "voice-direct" =
    renderMode === "voice"
      ? "voice-direct"
      : renderMode === "vidu"
      ? isViduLive || hasViduKey
        ? "vidu-rtc"
        : "voice-fallback"
      : isRealGpu && isAvatarBoundReady
      ? "avatar-gpu"
      : isMockGpu && isAvatarBoundReady
      ? "avatar-mock"
      : "voice-fallback";
  const currentAvatarItem = avatars.find((a) => a.id === selectedAvatar);

  const refreshViduCredits = (forceRefresh = false, retryCount = 0) => {
    const qs = forceRefresh ? "?refresh=1" : "";
    apiFetch(`/api/vidu/credits${qs}`)
      .then((r) => r.json())
      .then((d: { ok?: boolean; credits?: ViduCreditsSummary }) => {
        if (d.ok && d.credits) setViduCredits(d.credits);
      })
      .catch(() => {});
    setViduCloudStatus("loading");
    apiFetch(`/api/vidu/avatars${qs}`)
      .then((r) => r.json())
      .then(
        (d: {
          ok?: boolean;
          avatars?: Array<{ id: string; name: string; status: string; imageUri?: string; previewUrl?: string }>;
        }) => {
          if (d.ok && Array.isArray(d.avatars)) {
            setViduCloudAvatars(d.avatars.filter((a) => !a.status || a.status === "success"));
            setViduCloudStatus("ready");
          } else if (retryCount < 1) {
            setTimeout(() => refreshViduCredits(false, retryCount + 1), 1600);
          } else {
            setViduCloudStatus("error");
          }
        }
      )
      .catch(() => {
        if (retryCount < 1) {
          setTimeout(() => refreshViduCredits(false, retryCount + 1), 1600);
        } else {
          setViduCloudStatus("error");
        }
      });
  };

  const handleSelectViduCloudAvatar = (nextId: string) => {
    setSelectedViduAvatarId(nextId);
    const found = viduCloudAvatars.find((a) => a.id === nextId);
    const targetUrl = found?.previewUrl || found?.imageUri;
    if (targetUrl) {
      stageRef.current?.setFallbackImageUrl(targetUrl);
    } else if (customAvatarB64Ref.current) {
      stageRef.current?.setFallbackImageUrl(`data:image/jpeg;base64,${customAvatarB64Ref.current}`);
    } else {
      stageRef.current?.setFallbackImageUrl(`/assets/${encodeURIComponent(selectedAvatarRef.current)}`);
    }
  };

  const pushLog = (level: "info" | "warn" | "error", source: string, message: string) => {
    setLogs((prev) => [...prev.slice(-80), { ts: Date.now(), level, source, message }]);
  };

  const appendChat = (role: "user" | "ai" | "sys" | "err", text: string) => {
    if (!text.trim()) return;
    setChatHistory((prev) => [...prev.slice(-40), { id: `${Date.now()}-${Math.random()}`, role, text }]);
  };

  const sendControl = (msg: ClientControlMessage) => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(msg));
    }
  };

  // LocAvatar playback stack (MSE player / LiveKit dual-stack / ducker / diagnostics / beforeunload)
  const {
    playerRef: locAvatarPlayerRef,
    livekitRef: livekitSessionRef,
    duckerRef: locAvatarDuckerRef,
    lastVoiceTsRef: lastLocAvatarVoiceTsRef,
    videoVisible: locAvatarVideoVisible,
    setVideoVisible: setLocAvatarVideoVisible,
    startSession: startLocAvatarSession,
    stopPlayback: stopLocAvatarPlayback,
    resetPlayback: resetLocAvatarPlayback,
    disposePlayback: disposeLocAvatarPlayback,
    handleLiveKitToken,
  } = useLocAvatarSession({
    getVideo: () => viduVideoRef.current,
    getAppMode: () => appModeRef.current,
    isLocAvatarBackend: () => resolveBackendForMode(appModeRef.current) === "locavatar",
    sendControl,
    pushLog,
  });

  const { handleLocAvatarMessage } = useGatewayLocAvatarSocket({
    setLocAvatarStatus,
    setAiSubtitle,
    pushLog,
    onLiveKitToken: handleLiveKitToken,
  });

  const flushPrerollHold = (runId: string) => {
    const held = prerollHoldByRunRef.current.get(runId);
    if (!held) return;
    if (held.timer !== null && typeof clearTimeout === "function") {
      clearTimeout(held.timer);
    }
    prerollHoldByRunRef.current.delete(runId);
    prerollReleasedRunsRef.current.add(runId);
    if (cancelledRunsRef.current.has(runId)) {
      stageRef.current?.releaseVideoChunk?.(held.videoKey);
      return;
    }
    audioRef.current?.enqueuePcm({
      runId: held.runId,
      turnId: held.turnId,
      chunkIds: held.chunkIds,
      chunkOffsets: held.chunkOffsets,
      sampleRate: held.sampleRate,
      pcm: held.pcm,
      videoKey: held.videoKey,
      isFinal: held.isFinal,
    });
  };

  const dropPrerollHold = (runId?: string) => {
    if (runId) {
      const held = prerollHoldByRunRef.current.get(runId);
      if (held) {
        if (held.timer !== null && typeof clearTimeout === "function") clearTimeout(held.timer);
        stageRef.current?.releaseVideoChunk?.(held.videoKey);
        prerollHoldByRunRef.current.delete(runId);
      }
      return;
    }
    for (const held of prerollHoldByRunRef.current.values()) {
      if (held.timer !== null && typeof clearTimeout === "function") clearTimeout(held.timer);
      stageRef.current?.releaseVideoChunk?.(held.videoKey);
    }
    prerollHoldByRunRef.current.clear();
  };

  const maybeCompleteRun = (runId: string, turnId?: string) => {
    if (!runId || completedSentRunsRef.current.has(runId) || cancelledRunsRef.current.has(runId)) {
      return;
    }
    const pending = pendingSegmentsByRunRef.current.get(runId) ?? 0;
    const decoding = decodingByRunRef.current.get(runId) ?? 0;
    if (pending > 0 || decoding > 0) return;

    const received = receivedChunksByRunRef.current.get(runId) ?? 0;
    const completed = completedChunksByRunRef.current.get(runId) ?? 0;
    const expected = expectedChunksByRunRef.current.get(runId);
    const renderComplete = renderCompleteRunsRef.current.has(runId);
    const finalSeen = finalChunkSeenRunsRef.current.has(runId);

    const readyByCount = renderComplete && expected !== undefined && expected > 0 && completed >= expected;
    const readyByFinal = audioDoneRunsRef.current.has(runId) && finalSeen && received > 0 && completed >= received;
    if (!readyByCount && !readyByFinal) return;

    completedSentRunsRef.current.add(runId);
    const doneTs = Date.now();
    playerCompletedTsByRunRef.current.set(runId, doneTs);
    const audit = turnAuditByRunRef.current.get(runId) ?? { runId };
    audit.playerCompletedTs = doneTs;
    turnAuditByRunRef.current.set(runId, audit);
    const resolvedTurnId = turnId || runTurnIdRef.current.get(runId) || "";
    sendControl({ type: "playback.completed", runId, turnId: resolvedTurnId });
    audioRef.current?.markTurnFinished?.(runId);
    audioDoneRunsRef.current.delete(runId);
    pushLog("info", "audio", `✓ 播放器实际播完 [run=${runId.slice(0, 8)}]`);
  };

  const spawnFloatingHearts = (count = 3) => {
    const emojis = ["❤️", "💗", "💖", "✨", "🫶"];
    const created: FloatingHeart[] = [];
    for (let i = 0; i < count; i++) {
      created.push({
        id: `h-${Date.now()}-${++heartSeqRef.current}`,
        emoji: emojis[(heartSeqRef.current + i) % emojis.length],
        offsetX: Math.round((Math.random() - 0.5) * 34),
        driftX: Math.round((Math.random() - 0.5) * 44),
      });
    }
    setFloatingHearts((prev) => [...prev.slice(-14), ...created]);
    if (typeof setTimeout === "function") {
      const ids = new Set(created.map((c) => c.id));
      setTimeout(() => {
        setFloatingHearts((prev) => prev.filter((h) => !ids.has(h.id)));
      }, 2200);
    }
  };

  const showEnterRibbon = (user: string, id?: string) => {
    const level = 8 + (user.charCodeAt(0) % 24);
    setStageEnterRibbon({ id: id || `ent-${Date.now()}`, user, level });
    if (enterRibbonTimerRef.current !== null && typeof clearTimeout === "function") {
      clearTimeout(enterRibbonTimerRef.current);
    }
    if (typeof setTimeout === "function") {
      enterRibbonTimerRef.current = setTimeout(() => {
        setStageEnterRibbon(null);
        enterRibbonTimerRef.current = null;
      }, 3600);
    }
  };

  const prewarmViduAvatar = (avatarId: string, customBase64?: string) => {
    if (!hasViduKeyRef.current || typeof fetch !== "function") return;
    apiFetch("/api/vidu/prewarm-avatar", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ avatarId, customAvatarBase64: customBase64 }),
    })
      .then((r) => r.json())
      .then((d: { ok?: boolean; cached?: boolean }) => {
        if (d.ok && !d.cached) {
          pushLog("info", "vidu", `✓ 已免费预热主播人像素材至微度缓存 (${avatarId})，开播更快更稳`);
        }
      })
      .catch(() => {});
  };

  useEffect(() => {
    apiFetch("/api/avatars")
      .then((r) => r.json())
      .then((data: { defaultAvatar: string; avatars: AvatarItem[] }) => {
        setAvatars(data.avatars || []);
        if (data.defaultAvatar) {
          setSelectedAvatar(data.defaultAvatar);
          stageRef.current?.setFallbackImageUrl(`/assets/${encodeURIComponent(data.defaultAvatar)}`);
          const matched = (data.avatars || []).find((a) => a.id === data.defaultAvatar);
          stageRef.current?.setIdleVideoUrl(matched?.idleVideoUrl ?? null);
        }
      })
      .catch(() => {});

    apiFetch("/api/moss/voices")
      .then((r) => r.json())
      .then((data: { ok?: boolean; voices?: VoiceOption[] }) => {
        if (data.ok && Array.isArray(data.voices) && data.voices.length > 0) {
          setVoiceOptions(data.voices);
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (viduStatus.phase !== "live" || !viduStatus.startedAt) {
      setViduElapsedSec(0);
      return;
    }
    if (typeof setInterval !== "function") return;
    const startTs = viduStatus.startedAt;
    const id = setInterval(() => {
      setViduElapsedSec(Math.max(0, Math.floor((Date.now() - startTs) / 1000)));
    }, 1000);
    return () => {
      if (typeof clearInterval === "function") clearInterval(id);
    };
  }, [viduStatus.phase, viduStatus.startedAt]);

  // Track Vidu warm-up elapsed seconds cleanly while waiting for non-black real host frame
  useEffect(() => {
    const warming =
      renderMode === "vidu" &&
      (viduStatus.phase === "creating" ||
        viduStatus.phase === "connecting" ||
        (viduStatus.phase === "live" && !viduRtcState.firstFrameRendered));
    if (!warming) {
      setViduWarmupSec(0);
      return;
    }
    if (typeof setInterval !== "function") return;
    const started = viduLifecycleRef.current.createdTs || Date.now();
    setViduWarmupSec(Math.max(0, Math.floor((Date.now() - started) / 1000)));
    const id = setInterval(() => {
      setViduWarmupSec(Math.max(0, Math.floor((Date.now() - started) / 1000)));
    }, 1000);
    return () => {
      if (typeof clearInterval === "function") clearInterval(id);
    };
  }, [renderMode, viduStatus.phase, viduRtcState.firstFrameRendered]);

  // 1V1 realistic phone call duration timer
  useEffect(() => {
    if (mossState !== "ready") {
      setCallElapsedSec(0);
      return;
    }
    if (typeof setInterval !== "function") return;
    const startTs = Date.now();
    const id = setInterval(() => {
      setCallElapsedSec(Math.max(0, Math.floor((Date.now() - startTs) / 1000)));
    }, 1000);
    return () => {
      if (typeof clearInterval === "function") clearInterval(id);
    };
  }, [mossState]);

  // 1V1 soft WebAudio phone dial ringback tone while calling (auto-stops immediately on connect/hangup!)
  useEffect(() => {
    const stopDialTone = () => {
      if (dialToneTimerRef.current !== null && typeof clearInterval === "function") {
        clearInterval(dialToneTimerRef.current);
        dialToneTimerRef.current = null;
      }
      if (dialToneCtxRef.current) {
        try {
          void dialToneCtxRef.current.close?.();
        } catch {}
        dialToneCtxRef.current = null;
      }
    };
    if (appMode !== "1v1" || mossState !== "connecting") {
      stopDialTone();
      return;
    }
    const win = typeof window !== "undefined" ? (window as unknown as Record<string, any>) : null;
    const AC = win?.AudioContext || win?.webkitAudioContext;
    if (!AC || typeof setInterval !== "function") return;
    const playBeep = () => {
      try {
        if (!dialToneCtxRef.current || dialToneCtxRef.current.state === "closed") {
          dialToneCtxRef.current = new AC();
        }
        const ctx = dialToneCtxRef.current;
        if (!ctx) return;
        if (ctx.state === "suspended") void ctx.resume().catch(() => {});
        const now = ctx.currentTime;
        const osc1 = ctx.createOscillator();
        const osc2 = ctx.createOscillator();
        const gain = ctx.createGain();
        osc1.frequency.value = 440;
        osc2.frequency.value = 480;
        gain.gain.setValueAtTime(0.0001, now);
        gain.gain.exponentialRampToValueAtTime(0.032, now + 0.04);
        gain.gain.setValueAtTime(0.032, now + 0.72);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.85);
        osc1.connect(gain);
        osc2.connect(gain);
        gain.connect(ctx.destination);
        osc1.start(now);
        osc2.start(now);
        osc1.stop(now + 0.88);
        osc2.stop(now + 0.88);
      } catch {}
    };
    playBeep();
    dialToneTimerRef.current = setInterval(playBeep, 2800);
    return stopDialTone;
  }, [appMode, mossState]);

  // Optional Douyin live room atmosphere simulator (default OFF; toggle ON for lively brand demos!)
  useEffect(() => {
    if (appMode !== "live" || !liveAtmosphereOn || typeof setInterval !== "function") return;
    let tick = 0;
    const id = setInterval(() => {
      tick += 1;
      const guest = AMBIENT_ENTER_NAMES[tick % AMBIENT_ENTER_NAMES.length];
      showEnterRibbon(guest, `amb-${Date.now()}`);
      spawnFloatingHearts(2);
      setLiveViewerCount((n) => Math.max(880, n + Math.floor(Math.random() * 19) - 6));
      setLiveLikeCount((n) => n + Math.floor(Math.random() * 68) + 18);
    }, 3800);
    return () => {
      if (typeof clearInterval === "function") clearInterval(id);
    };
  }, [appMode, liveAtmosphereOn]);

  useEffect(() => {
    if (canvasRef.current && !stageRef.current) {
      const stage = new AvatarStageRenderer(canvasRef.current);
      stage.setFallbackImageUrl(`/assets/${encodeURIComponent(selectedAvatar)}`);
      stage.setVisualStateListener?.((st: StageVisualState) => {
        setSpeakingVideoVisible(st.speakingVideoVisible);
        if (st.speakingRunId) {
          const audit = turnAuditByRunRef.current.get(st.speakingRunId) ?? { runId: st.speakingRunId };
          if (st.firstSpeakingFrameTs && !audit.firstSpeakingFrameTs) {
            audit.firstSpeakingFrameTs = st.firstSpeakingFrameTs;
            if (audit.firstAudioEnqueueTs) {
              audit.audioToVideoFirstFrameMs = st.firstSpeakingFrameTs - audit.firstAudioEnqueueTs;
            }
          }
          if (st.lastSpeakingFrameTs) audit.lastSpeakingFrameTs = st.lastSpeakingFrameTs;
          if (st.speakingFrameCount > 0) audit.speakingFrameCount = st.speakingFrameCount;
          if (!st.speakingVideoVisible && st.visualStopTs) audit.visualStopTs = st.visualStopTs;
          turnAuditByRunRef.current.set(st.speakingRunId, audit);
        }
      });
      stage.start();
      stageRef.current = stage;
      if (typeof window !== "undefined") {
        (window as unknown as Record<string, unknown>).__momoStageDebug = () =>
          stage.captureDebugComparison?.();
      }
    }

    const audio = new AudioEngine({
      onMicChunk: (pcm16Bytes, rms) => {
        setMicRms(Math.min(1, rms * 5.2));
        const now = Date.now();
        if (rms > 0.01) {
          localVoiceActiveRef.current = true;
          lastLocalVoiceTsRef.current = now;
        } else if (
          localVoiceActiveRef.current &&
          !userSpeakingRef.current &&
          now - lastLocalVoiceTsRef.current >= 450
        ) {
          localVoiceActiveRef.current = false;
          if (videoDeferredDuringSpeechRef.current) {
            videoDeferredDuringSpeechRef.current = false;
            screenCapRef.current?.forceKeyFrame?.();
            cameraCapRef.current?.forceKeyFrame?.();
          }
        }

        // Adaptively track room noise floor while silent so speaker echo never causes volume pumping!
        if (!aiPlayingRef.current && !userSpeakingRef.current && rms < 0.04) {
          noiseFloorRef.current = noiseFloorRef.current * 0.96 + rms * 0.04;
        }

        // LocAvatar audio lives in the <video> element (not AudioEngine), so 1V1 ducking
        // ramps video.volume directly while live broadcast mode stays flat.
        const locAvatarDuckActive =
          backendsRef.current.oneToOne === "locavatar" &&
          appModeRef.current === "1v1" &&
          Boolean(locAvatarPlayerRef.current?.isRunning || livekitSessionRef.current?.active);

        // Echo-safe reversible local speech ducking:
        // Requires sustained speech strictly above both room noise floor and AI playback bleed (4 frames = 160ms),
        // and engages an automatic 60s echo-guard if speaker feedback causes 2 false ducks without upstream interrupt!
        if (
          !locAvatarDuckActive &&
          localDuckEnabledRef.current &&
          mossStateRef.current === "ready" &&
          renderModeRef.current !== "vidu"
        ) {
          const echoGuarded = now < echoGuardUntilRef.current;
          const duckThreshold = Math.max(0.055, noiseFloorRef.current * 3.2, aiRmsRef.current * 0.42);
          const speechDetectedForDuck =
            aiPlayingRef.current &&
            (userSpeakingRef.current || (!echoGuarded && rms > duckThreshold));
          if (speechDetectedForDuck) {
            localVoiceStreakRef.current += 1;
            const needFrames = userSpeakingRef.current ? 1 : 4;
            if (!localDuckedRef.current && localVoiceStreakRef.current >= needFrames) {
              localDuckedRef.current = true;
              audioRef.current?.setDucking?.(true);
              duckTracesRef.current.push({
                ts: now,
                action: "duck",
                reason: userSpeakingRef.current ? "server_vad_speech" : "sustained_speech",
                rms: Number(rms.toFixed(4)),
              });
              if (duckTracesRef.current.length > 80) duckTracesRef.current.splice(0, duckTracesRef.current.length - 80);
            }
          } else {
            localVoiceStreakRef.current = 0;
            if (
              localDuckedRef.current &&
              (!aiPlayingRef.current || (!userSpeakingRef.current && now - lastLocalVoiceTsRef.current >= 500))
            ) {
              localDuckedRef.current = false;
              audioRef.current?.setDucking?.(false);
              const wasFalseEcho = aiPlayingRef.current;
              duckTracesRef.current.push({
                ts: now,
                action: "restore",
                reason: wasFalseEcho ? "no_upstream_interrupt" : "playback_ended",
              });
              if (wasFalseEcho) {
                falseDuckStreakRef.current += 1;
                if (falseDuckStreakRef.current >= 2) {
                  echoGuardUntilRef.current = now + 60000;
                  falseDuckStreakRef.current = 0;
                  pushLog(
                    "info",
                    "audio",
                    "🔇 检测到外放回声波动，已自动锁定稳定音量 60 秒（仅响应服务端确认打断，戴耳机可获得更佳体感）"
                  );
                }
              }
            }
          }
        } else if (localDuckedRef.current) {
          localDuckedRef.current = false;
          localVoiceStreakRef.current = 0;
          audioRef.current?.setDucking?.(false);
        }

        if (locAvatarDuckActive) {
          const ducker = locAvatarDuckerRef.current;
          const locDuckThreshold = Math.max(0.02, noiseFloorRef.current * 2.5);
          if (ducker) {
            if (userSpeakingRef.current || rms > locDuckThreshold) {
              lastLocAvatarVoiceTsRef.current = now;
              ducker.setDucked(true);
            } else if (ducker.ducked && now - lastLocAvatarVoiceTsRef.current >= 600) {
              ducker.setDucked(false);
            }
          }
        } else if (locAvatarDuckerRef.current?.ducked) {
          locAvatarDuckerRef.current.setDucked(false);
        }

        // Live broadcast never forwards mic PCM for LocAvatar (the bridge owns continuous pickup).
        const micSuppressedForLocAvatarLive =
          backendsRef.current.live === "locavatar" && appModeRef.current === "live";
        // Only forward mic PCM when MOSS-Live is actually ready (prevents mic packet leaks on TLS/connect/gw failure!)
        if (
          !micSuppressedForLocAvatarLive &&
          mossStateRef.current === "ready" &&
          wsRef.current &&
          wsRef.current.readyState === WebSocket.OPEN
        ) {
          const pkt = new Uint8Array(1 + pcm16Bytes.byteLength);
          pkt[0] = BIN_TAG.MIC_AUDIO_PCM16;
          pkt.set(pcm16Bytes, 1);
          wsRef.current.send(pkt);
        }
      },
      onClock: (clock: AudioClockState) => {
        stageRef.current?.updateClock(clock);
        aiPlayingRef.current = clock.playing;
        aiRmsRef.current = clock.playing ? clock.rms : 0;
        setAiPlaying(clock.playing);
        setTelemetry((t) => (t.queuedMs === clock.queuedMs ? t : { ...t, queuedMs: clock.queuedMs }));
        const nowWall = Date.now();
        const runId = clock.runId || "";
        const hist = bufferHistoryRef.current;
        if (hist.length === 0 || nowWall - hist[hist.length - 1].ts >= 100) {
          hist.push({ ts: nowWall, runId, queuedMs: clock.queuedMs, playing: clock.playing });
          const cutoff = nowWall - 12000;
          while (hist.length > 0 && hist[0].ts < cutoff) hist.shift();
        }
        const now = performance.now();
        const prev = lastBufferReportRef.current;
        if (
          clock.playing !== prev.playing ||
          runId !== prev.runId ||
          Math.abs(clock.queuedMs - prev.queuedMs) >= 120 ||
          (clock.playing && now - prev.ts >= 200)
        ) {
          lastBufferReportRef.current = { runId, queuedMs: clock.queuedMs, playing: clock.playing, ts: now };
          sendControl({ type: "playback.buffer", runId, queuedMs: clock.queuedMs, playing: clock.playing });
        }
      },
      onChunkDone: ({ runId, turnId, chunkId }) => {
        if (!runId || !chunkId || cancelledRunsRef.current.has(runId)) return;
        let sent = sentChunkIdsByRunRef.current.get(runId);
        if (!sent) {
          sent = new Set<string>();
          sentChunkIdsByRunRef.current.set(runId, sent);
        }
        if (sent.has(chunkId)) return;
        sent.add(chunkId);
        sendControl({ type: "playback.chunk.completed", runId, turnId, chunkId });
      },
      onSegmentDone: ({ runId, turnId, chunkIds, videoKey }) => {
        stageRef.current?.releaseVideoChunk?.(videoKey);
        if (cancelledRunsRef.current.has(runId)) return;
        let sent = sentChunkIdsByRunRef.current.get(runId);
        if (!sent) {
          sent = new Set<string>();
          sentChunkIdsByRunRef.current.set(runId, sent);
        }
        for (const cid of chunkIds) {
          if (!sent.has(cid)) {
            sent.add(cid);
            sendControl({ type: "playback.chunk.completed", runId, turnId, chunkId: cid });
          }
        }
        completedChunksByRunRef.current.set(runId, (completedChunksByRunRef.current.get(runId) ?? 0) + 1);
        const rem = Math.max(0, (pendingSegmentsByRunRef.current.get(runId) ?? 1) - 1);
        pendingSegmentsByRunRef.current.set(runId, rem);
        maybeCompleteRun(runId, turnId);
      },
      onInterrupted: ({ runId, turnId, playedAudioMs }) => {
        if (runId && stageRef.current?.clearRunChunks) {
          stageRef.current.clearRunChunks(runId);
        } else {
          stageRef.current?.clearAllChunks?.();
        }
        if (runId && !stoppedSentRunsRef.current.has(runId)) {
          stoppedSentRunsRef.current.add(runId);
          const t0 = interruptStartTsRef.current.get(runId);
          const workletAckMs = t0 !== undefined ? Number((performance.now() - t0).toFixed(1)) : 0;
          for (let i = interruptTracesRef.current.length - 1; i >= 0; i--) {
            if (interruptTracesRef.current[i].runId === runId) {
              interruptTracesRef.current[i].workletAckMs = workletAckMs;
              interruptTracesRef.current[i].playedAudioMs = playedAudioMs;
              break;
            }
          }
          sendControl({ type: "playback.stopped", runId, turnId, playedAudioMs });
          pushLog(
            "info",
            "audio",
            `音频线程确认清空 (${workletAckMs}ms) · 累计已播 ${playedAudioMs}ms [run=${runId.slice(0, 8)}]`
          );
          audioDoneRunsRef.current.delete(runId);
          pendingSegmentsByRunRef.current.delete(runId);
        }
      },
      onUnderrun: ({ active, runId, durationMs }) => {
        const nowTs = Date.now();
        const isTail =
          !runId ||
          completedSentRunsRef.current.has(runId) ||
          renderCompleteRunsRef.current.has(runId) ||
          cancelledRunsRef.current.has(runId);
        underrunTracesRef.current.push({
          ts: nowTs,
          runId,
          kind: isTail ? "tail" : "mid-turn",
          active,
          durationMs,
        });
        if (underrunTracesRef.current.length > 100) {
          underrunTracesRef.current.splice(0, underrunTracesRef.current.length - 100);
        }
        if (isTail) return;
        const queuedNow = lastBufferReportRef.current.queuedMs >= 0 ? lastBufferReportRef.current.queuedMs : 0;
        underrunSnapshotsRef.current.push({
          ts: nowTs,
          runId,
          active,
          durationMs,
          queuedMs: queuedNow,
          bufferHistory: bufferHistoryRef.current.filter((b) => b.ts >= nowTs - 5000),
        });
        if (underrunSnapshotsRef.current.length > 30) {
          underrunSnapshotsRef.current.splice(0, underrunSnapshotsRef.current.length - 30);
        }
        sendControl({
          type: "diagnostics.underrun",
          runId,
          active,
          durationMs,
          queuedMs: queuedNow,
          ts: nowTs,
        });
        if (active) {
          setTelemetry((t) => ({ ...t, underrunCount: t.underrunCount + 1 }));
          pushLog("warn", "audio", `句中缓冲见底 (underrun) [run=${runId.slice(0, 8)}]`);
        } else if (durationMs && durationMs > 0) {
          pushLog("info", "audio", `缓冲恢复 · 停顿 ${durationMs}ms [run=${runId.slice(0, 8)}]`);
        }
      },
    });
    audioRef.current = audio;

    const proto = window.location.protocol === "https:" ? "wss" : "ws";
    const gwUrl = `${proto}://${window.location.host}/ws`;
    let ws: WebSocket;
    let reconnectTimer: number | null = null;
    let disposed = false;

    const connectGw = () => {
      ws = new WebSocket(withWsToken(gwUrl));
      ws.binaryType = "arraybuffer";
      wsRef.current = ws;

      ws.onopen = () => {
        setGwConnected(true);
        pushLog("info", "web", "已连接本地 Momo Gateway");
      };

      ws.onmessage = async (ev) => {
        if (ev.data instanceof ArrayBuffer) {
          const buf = new Uint8Array(ev.data);
          const tag = buf[0];
          if (tag === BIN_TAG.LOCAVATAR_MEDIA) {
            const { meta, payload } = decodeLocAvatarMediaPacket(buf);
            locAvatarPlayerRef.current?.handlePacket(meta, payload);
            return;
          }
          if (tag === BIN_TAG.VIDU_MONITOR_PCM) {
            viduPcmMonitorRef.current?.receive(buf);
            return;
          }
          if (tag === BIN_TAG.DIRECT_AUDIO_CHUNK) {
            if (viduPcmRequestedRef.current) return;
            const { meta, pcm } = decodeDirectAudioPacket(buf);
            if (cancelledRunsRef.current.has(meta.runId)) return;
            const epoch = globalInterruptEpochRef.current;
            decodingByRunRef.current.set(meta.runId, (decodingByRunRef.current.get(meta.runId) ?? 0) + 1);
            try {
              await audioRef.current?.ensurePlayer();
            } finally {
              decodingByRunRef.current.set(
                meta.runId,
                Math.max(0, (decodingByRunRef.current.get(meta.runId) ?? 1) - 1)
              );
            }
            if (cancelledRunsRef.current.has(meta.runId) || globalInterruptEpochRef.current !== epoch) {
              return;
            }
            // Critical P0 fix (mid-turn GPU drop recovery ordering): flush any held Slice 1 GPU preroll
            // BEFORE enqueuing recovered DIRECT_AUDIO_CHUNK so audio plays in 100% chronological order!
            flushPrerollHold(meta.runId);
            prerollReleasedRunsRef.current.add(meta.runId);
            runTurnIdRef.current.set(meta.runId, meta.turnId);
            receivedChunksByRunRef.current.set(
              meta.runId,
              (receivedChunksByRunRef.current.get(meta.runId) ?? 0) + 1
            );
            pendingSegmentsByRunRef.current.set(
              meta.runId,
              (pendingSegmentsByRunRef.current.get(meta.runId) ?? 0) + 1
            );
            audioRef.current?.enqueuePcm({
              runId: meta.runId,
              turnId: meta.turnId,
              chunkIds: [meta.chunkId],
              sampleRate: meta.sampleRate,
              pcm,
              videoKey: null,
            });
            const directAudit = turnAuditByRunRef.current.get(meta.runId) ?? { runId: meta.runId };
            if (!directAudit.firstAudioEnqueueTs) {
              directAudit.firstAudioEnqueueTs = Date.now();
              turnAuditByRunRef.current.set(meta.runId, directAudit);
            }
          } else if (tag === BIN_TAG.AVATAR_VIDEO_CHUNK) {
            const { meta, pcm, frames } = decodeAvatarVideoChunk(buf);
            if (cancelledRunsRef.current.has(meta.runId)) return;
            const epoch = globalInterruptEpochRef.current;
            const avatarEpochAtStart = avatarSwitchEpochRef.current;
            const vKey = `${meta.runId}:${meta.chunkSeq}:${++videoSeqCounterRef.current}`;
            decodingByRunRef.current.set(meta.runId, (decodingByRunRef.current.get(meta.runId) ?? 0) + 1);
            const tDec0 = performance.now();
            let acceptedVideo = true;
            try {
              const [, addRes] = await Promise.all([
                audioRef.current?.ensurePlayer(),
                stageRef.current?.addVideoChunk(vKey, meta, frames),
              ]);
              if (addRes === false) acceptedVideo = false;
            } finally {
              decodingByRunRef.current.set(
                meta.runId,
                Math.max(0, (decodingByRunRef.current.get(meta.runId) ?? 1) - 1)
              );
            }
            const decodeMs = Number((performance.now() - tDec0).toFixed(1));
            if (cancelledRunsRef.current.has(meta.runId) || globalInterruptEpochRef.current !== epoch) {
              stageRef.current?.releaseVideoChunk?.(vKey);
              return;
            }
            // Critical P0 fix: if user switched portrait while this chunk was decoding, discard its old video
            // frames completely (never flash old face!) while keeping audio intact for smooth playback!
            const staleAvatar = !acceptedVideo || avatarSwitchEpochRef.current !== avatarEpochAtStart;
            const resolvedVideoKey = staleAvatar ? null : vKey;
            if (staleAvatar) {
              stageRef.current?.releaseVideoChunk?.(vKey);
            } else {
              setTelemetry((t) => ({ ...t, decodeMs }));
              setHasPasteBox(Boolean(meta.pasteBox));
            }
            runTurnIdRef.current.set(meta.runId, meta.turnId);
            receivedChunksByRunRef.current.set(
              meta.runId,
              (receivedChunksByRunRef.current.get(meta.runId) ?? 0) + 1
            );
            if (meta.isFinal) {
              finalChunkSeenRunsRef.current.add(meta.runId);
            }
            pendingSegmentsByRunRef.current.set(
              meta.runId,
              (pendingSegmentsByRunRef.current.get(meta.runId) ?? 0) + 1
            );
            const canPreroll =
              typeof setTimeout === "function" &&
              !staleAvatar &&
              !meta.isFinal &&
              !renderCompleteRunsRef.current.has(meta.runId) &&
              !prerollReleasedRunsRef.current.has(meta.runId) &&
              !prerollHoldByRunRef.current.has(meta.runId) &&
              (receivedChunksByRunRef.current.get(meta.runId) ?? 0) === 1;

            if (canPreroll) {
              // Brief 120ms preroll guard (Slice #1 already has 960ms PCM -> >1080ms total runway for Slice #2)
              const timer = setTimeout(() => {
                flushPrerollHold(meta.runId);
              }, PREROLL_MAX_WAIT_MS);
              prerollHoldByRunRef.current.set(meta.runId, {
                runId: meta.runId,
                turnId: meta.turnId,
                chunkIds: meta.chunkIds,
                chunkOffsets: meta.chunkOffsets,
                sampleRate: meta.sampleRate,
                pcm,
                videoKey: vKey,
                isFinal: meta.isFinal,
                timer,
              });
            } else {
              // Slice 2 (or final slice) arrived -> flush Slice 1 immediately before Slice 2 so they play seamlessly!
              flushPrerollHold(meta.runId);
              prerollReleasedRunsRef.current.add(meta.runId);
              const avAudit = turnAuditByRunRef.current.get(meta.runId) ?? { runId: meta.runId };
              if (!avAudit.firstAudioEnqueueTs) {
                avAudit.firstAudioEnqueueTs = Date.now();
                turnAuditByRunRef.current.set(meta.runId, avAudit);
              }
              audioRef.current?.enqueuePcm({
                runId: meta.runId,
                turnId: meta.turnId,
                chunkIds: meta.chunkIds,
                chunkOffsets: meta.chunkOffsets,
                sampleRate: meta.sampleRate,
                pcm,
                videoKey: resolvedVideoKey,
                isFinal: meta.isFinal,
              });
            }
          } else if (BIN_TAG.AVATAR_IDLE_LOOP !== undefined && tag === BIN_TAG.AVATAR_IDLE_LOOP) {
            const { meta, frames } = decodeAvatarIdleLoop(buf);
            const avatarEpochAtStart = avatarSwitchEpochRef.current;
            const applied = await stageRef.current?.setIdleLoop?.(meta, frames);
            if (applied === false || avatarSwitchEpochRef.current !== avatarEpochAtStart) {
              return;
            }
            setHasPasteBox(Boolean(meta.pasteBox));
            pushLog(
              "info",
              "avatar",
              `收到后端 Idle 帧 (${frames.length} 帧 · ${meta.backend}${meta.pasteBox ? " · 原图贴回已启用" : ""})`
            );
          }
          return;
        }

        const msg = JSON.parse(ev.data as string) as ServerControlMessage;
        switch (msg.type) {
          case "gateway.hello":
            // A fresh gateway WS never inherits a previous MOSS session; reset local ready state cleanly!
            mossStateRef.current = "idle";
            setMossState("idle");
            setMossSessionId("");
            setHasMossKey(msg.hasMossKey);
            const legacyBackend = msg.brainBackend === "locavatar" ? "locavatar" : "moss";
            const resolvedBackends: { oneToOne: "moss" | "locavatar"; live: "moss" | "locavatar" } = msg.backends
              ? {
                  oneToOne: msg.backends.oneToOne === "locavatar" ? "locavatar" : "moss",
                  live: msg.backends.live === "locavatar" ? "locavatar" : "moss",
                }
              : { oneToOne: legacyBackend, live: legacyBackend };
            backendsRef.current = { ...resolvedBackends };
            setBackends({ ...resolvedBackends });
            const activeBackend = appModeRef.current === "live" ? resolvedBackends.live : resolvedBackends.oneToOne;
            brainBackendRef.current = activeBackend;
            hasLocAvatarRef.current = Boolean(msg.hasLocAvatar);
            setBrainBackend(activeBackend);
            setHasLocAvatar(Boolean(msg.hasLocAvatar));
            setTransport(msg.transport === "livekit" ? "livekit" : "ws");
            setHasLiveKit(Boolean(msg.hasLiveKit));
            if (msg.locAvatar) setLocAvatarStatus(msg.locAvatar);
            if (
              urlOptsRef.current.autostart &&
              urlOptsRef.current.broadcast &&
              activeBackend === "locavatar" &&
              !autoStartAttemptedRef.current
            ) {
              autoStartAttemptedRef.current = true;
              const connectFn = handleConnectRef.current;
              if (connectFn) {
                void connectFn();
              } else if (typeof setTimeout === "function") {
                setTimeout(() => void handleConnectRef.current?.(), 0);
              }
            }
            hasViduKeyRef.current = Boolean(msg.hasViduKey);
            setHasViduKey(Boolean(msg.hasViduKey));
            if (msg.defaultViduModel) setViduModel(msg.defaultViduModel);
            if (msg.viduStatus) setViduStatus(msg.viduStatus);
            if (msg.viduActions) setViduActions(msg.viduActions);
            setAvatarServer(msg.avatarServer);
            setAvatarUrlInput(msg.avatarServer.url);
            setAvatarModelType(msg.avatarServer.modelType);
            // Sync current frontend renderMode & custom portrait (if uploaded while gw disconnected) on hello
            sendControl({ type: "render.mode", mode: renderModeRef.current });
            if (customAvatarB64Ref.current) {
              sendControl({
                type: "avatar.select",
                avatarId: selectedAvatarRef.current,
                imageBase64: customAvatarB64Ref.current,
                modelType: msg.avatarServer.modelType,
              });
            }
            if (msg.liveConfig) {
              setAutoReplyDanmaku(msg.liveConfig.autoReply);
              setLiveWebhookUrl(msg.liveConfig.webhookUrl);
              if (typeof msg.liveConfig.idleChatterSec === "number") {
                setIdleChatterSec(msg.liveConfig.idleChatterSec);
              }
            }
            if (msg.liveStats) {
              setLiveStats(msg.liveStats);
            }
            if (msg.hasViduKey) {
              refreshViduCredits();
            }
            setPersona((p) => ({
              ...p,
              model: msg.defaultModel || p.model,
              voiceName: msg.defaultVoice || p.voiceName,
            }));
            break;

          case "locavatar.status":
          case "locavatar.event":
          case "livekit.token":
            handleLocAvatarMessage(msg);
            break;

          case "vidu.status":
            setViduStatus(msg.status);
            if (msg.status.phase === "live" && !viduLifecycleRef.current.createdTs) {
              viduLifecycleRef.current.createdTs = Date.now();
            }
            if (msg.status.phase === "idle" || msg.status.phase === "error" || msg.status.phase === "unconfirmed") {
              viduRtcRef.current?.leave?.().catch(() => {});
              setViduRtcState({
                joined: false,
                remoteOnline: false,
                remoteVideoSubscribed: false,
                firstFrameRendered: false,
                waitingTimeout: false,
                needsAudioClick: false,
                audioPlaybackState: "idle",
                videoWidth: 0,
                videoHeight: 0,
                presentedFrames: 0,
                decodedFrames: 0,
                videoBytesReceived: 0,
                placeholderFramesSkipped: 0,
                blackFramesSkipped: 0,
                partialJoinRecovered: false,
                lastError: "",
              });
              setViduActions({ active: null, queued: [], recent: [] });
              if (msg.status.phase === "idle") refreshViduCredits();
            }
            break;

          case "vidu.actions":
            setViduActions(msg.state);
            break;

          case "vidu.rtc": {
            const monitorOnly = viduPcmRequestedRef.current;
            viduLifecycleRef.current = { createdTs: viduLifecycleRef.current.createdTs, rtcReceivedTs: Date.now() };
            if (viduVideoRef.current) {
              const videoEl = viduVideoRef.current;
              import("./video/viduRtc")
                .then(async ({ ViduRtcPlayer }) => {
                  if (monitorOnly && !viduPcmMonitorRef.current) return;
                  if (!viduRtcRef.current) {
                    viduRtcRef.current = new ViduRtcPlayer({
                      onLog: (lvl, m) => pushLog(lvl, "vidu", m),
                      onStreamState: (st) => {
                        setViduRtcState({
                          joined: st.joined,
                          remoteOnline: st.remoteOnline,
                          remoteVideoSubscribed: st.remoteVideoSubscribed,
                          firstFrameRendered: st.firstFrameRendered,
                          waitingTimeout: st.waitingTimeout,
                          needsAudioClick: st.needsAudioClick,
                          audioPlaybackState: st.audioPlaybackState,
                          videoWidth: st.videoWidth,
                          videoHeight: st.videoHeight,
                          presentedFrames: st.presentedFrames,
                          decodedFrames: st.decodedFrames,
                          videoBytesReceived: st.videoBytesReceived,
                          placeholderFramesSkipped: st.placeholderFramesSkipped,
                          blackFramesSkipped: st.blackFramesSkipped,
                          partialJoinRecovered: Boolean(st.partialJoinRecovered),
                          lastError: st.lastError || "",
                        });
                        viduLifecycleRef.current = {
                          ...viduLifecycleRef.current,
                          joinedTs: st.joinedTs ?? viduLifecycleRef.current.joinedTs,
                          remoteOnlineTs: st.remoteOnlineTs ?? viduLifecycleRef.current.remoteOnlineTs,
                          remoteVideoSubscribed: st.remoteVideoSubscribed,
                          firstDecodeCallbackTs: st.firstDecodeCallbackTs ?? viduLifecycleRef.current.firstDecodeCallbackTs,
                          firstRealDimTs: st.firstRealDimTs ?? viduLifecycleRef.current.firstRealDimTs,
                          firstFrameTs: st.firstFrameTs ?? viduLifecycleRef.current.firstFrameTs,
                          videoWidth: st.videoWidth || viduLifecycleRef.current.videoWidth,
                          videoHeight: st.videoHeight || viduLifecycleRef.current.videoHeight,
                          presentedFrames: st.presentedFrames,
                          decodedFrames: st.decodedFrames,
                          videoBytesReceived: st.videoBytesReceived,
                          placeholderFramesSkipped: st.placeholderFramesSkipped,
                          blackFramesSkipped: st.blackFramesSkipped,
                          audioPlaybackState: st.audioPlaybackState,
                          partialJoinRecovered: Boolean(st.partialJoinRecovered),
                          lastError: st.lastError || viduLifecycleRef.current.lastError,
                        };
                      },
                    });
                  }
                  if (selectedAudioOutputIdRef.current) {
                    await viduRtcRef.current.setOutputDevice?.(selectedAudioOutputIdRef.current);
                  }
                  await viduRtcRef.current.join(msg.rtc, videoEl, !monitorOnly);
                })
                .catch((err) => {
                  pushLog("error", "vidu", `加入微度 RTC 失败: ${String(err)}`);
                });
            }
            break;
          }

          case "avatar.status": {
            const prevConn = prevAvatarConnectedRef.current;
            prevAvatarConnectedRef.current = msg.info.connected;
            setAvatarServer(msg.info);
            setAvatarModelType(msg.info.modelType);
            if (prevConn === true && !msg.info.connected) {
              setSpeakingVideoVisible(false);
              setLastFallbackInfo({ reason: "gpu_disconnected", ts: Date.now() });
              appendChat("err", "⚠ 云端 GPU 渲染连接断开，当前通话已降级为纯语音（重连并重新绑定角色后将在下一话轮恢复视频）");
              pushLog("error", "avatar", `渲染连接已断开 (${msg.info.url})，未重连前将降级纯语音`);
            } else if (prevConn === false && msg.info.connected) {
              const label = msg.info.backend.includes("mock")
                ? `本地 Mock (${msg.info.backend})`
                : `真实 GPU (${msg.info.gpu})`;
              appendChat("sys", `✓ 渲染端已恢复：${label}（正在自动绑定当前角色，完成后下一话轮恢复视频）`);
              pushLog("info", "avatar", `渲染端已连接：${label}`);
            } else if (msg.info.bindState === "error" && msg.info.bindError) {
              appendChat("err", `✕ 角色绑定失败：${msg.info.bindError}，可点击右侧「重试绑定」`);
            } else if (msg.info.bindState === "ready") {
              setLastFallbackInfo(null);
            }
            break;
          }

          case "moss.status": {
            if (msg.state === "error") closeViduPcmMonitor();
            const prevState = mossStateRef.current;
            mossStateRef.current = msg.state;
            setMossState(msg.state);
            if (msg.state === "ready") {
              audioRef.current?.resetCaptureSamples?.();
            } else {
              setStandbyState({ paused: false });
            }
            if (msg.sessionId) setMossSessionId(msg.sessionId);
            if (msg.videoConfig !== undefined) videoConfigRef.current = msg.videoConfig;
            if (msg.message) pushLog(msg.state === "error" ? "error" : "info", "moss", msg.message);
            // Critical P0 fix: immediately release mic & video capture on connection failure or unexpected close
            if (
              msg.state === "error" ||
              (msg.state === "idle" && (prevState === "connecting" || prevState === "ready" || prevState === "closing"))
            ) {
              dropPrerollHold();
              audioRef.current?.stopMic?.();
              stopAllVideo();
              audioRef.current?.clearPlayback?.();
              stageRef.current?.clearAllChunks?.();
              viduRtcRef.current?.leave?.().catch(() => {});
              stopLocAvatarPlayback();
              locAvatarDuckerRef.current?.reset();
              if (msg.state === "error") {
                appendChat(
                  "err",
                  `⚠ 连接异常 (${msg.message || "握手失败"})，已自动停止麦克风与画面采集，请点击重试`
                );
              }
            }
            break;
          }

          case "moss.media_output":
            setActiveMediaOutput({
              deliveryLeadMs: msg.deliveryLeadMs,
              speed: msg.speed,
              volumeDb: msg.volumeDb,
            });
            setPersona((p) => ({
              ...p,
              deliveryLeadMs: msg.deliveryLeadMs > 0 ? msg.deliveryLeadMs : p.deliveryLeadMs,
              speechSpeed: msg.speed,
              volumeDb: msg.volumeDb,
            }));
            break;

          case "moss.standby":
            setStandbyState({
              paused: msg.paused,
              reason: msg.reason,
              wakePolicy: msg.wakePolicy,
            });
            appendChat(
              "sys",
              msg.paused
                ? `💤 MOSS 1.1 进入低功耗待机 (${msg.wakePolicy === "speech_and_vision" ? "视听双唤醒" : "语音唤醒"})`
                : `☀ 已唤醒恢复活跃 (${msg.reason}${msg.pausedMs ? ` · 待机 ${(msg.pausedMs / 1000).toFixed(1)}s` : ""})`
            );
            break;

          case "input.completed":
            setLastInputOutcome(msg.outcome);
            if (msg.outcome === "no_response") {
              appendChat("sys", "🤫 模型判断本句无需插话 (no_response)");
            }
            break;

          case "response.created":
            if (msg.kind === "backchannel") {
              pushLog("info", "moss", `💬 简短附和回应 (backchannel) [run=${msg.runId.slice(0, 8)}]`);
            }
            break;

          case "response.cancelled":
            appendChat("sys", `✋ 已撤回排队播报${msg.clientEventId ? ` (${msg.clientEventId.slice(-6)})` : ""}`);
            break;

          case "live.danmaku":
            setDanmakuList((prev) => {
              const idx = prev.findIndex((d) => d.id === msg.item.id);
              if (idx >= 0) {
                const copy = prev.slice();
                copy[idx] = msg.item;
                return copy;
              }
              return [...prev.slice(-49), msg.item];
            });
            if (msg.item.danmakuType === "enter") {
              showEnterRibbon(msg.item.user, msg.item.id);
              setLiveViewerCount((n) => n + 1);
            } else if (msg.item.danmakuType === "gift" || msg.item.danmakuType === "superchat") {
              spawnFloatingHearts(msg.item.danmakuType === "gift" ? 6 : 4);
              setLiveLikeCount((n) => n + (msg.item.count || 1) * 120);
              const giftText =
                msg.item.danmakuType === "gift"
                  ? msg.item.gift || msg.item.content || "礼物"
                  : msg.item.content;
              const giftKind = msg.item.danmakuType as "gift" | "superchat";
              setStageGiftToast((prev) => {
                if (prev && prev.user === msg.item.user && prev.kind === giftKind && prev.text === giftText) {
                  return {
                    ...prev,
                    id: msg.item.id,
                    count: (prev.count || 1) + (msg.item.count || 1),
                  };
                }
                return {
                  id: msg.item.id,
                  user: msg.item.user,
                  kind: giftKind,
                  text: giftText,
                  count: msg.item.count,
                };
              });
              if (giftToastTimerRef.current !== null && typeof clearTimeout === "function") {
                clearTimeout(giftToastTimerRef.current);
              }
              if (typeof setTimeout === "function") {
                giftToastTimerRef.current = setTimeout(() => {
                  setStageGiftToast(null);
                  giftToastTimerRef.current = null;
                }, 6000);
              }
            }
            break;

          case "live.config":
            setAutoReplyDanmaku(msg.autoReply);
            setLiveWebhookUrl(msg.webhookUrl);
            if (typeof msg.idleChatterSec === "number") {
              setIdleChatterSec(msg.idleChatterSec);
            }
            break;

          case "live.stats":
            setLiveStats(msg.stats);
            break;

          case "moss.speech": {
            const wasSpeaking = userSpeakingRef.current;
            userSpeakingRef.current = msg.active;
            setUserSpeaking(msg.active);
            if (!msg.active && (wasSpeaking || videoDeferredDuringSpeechRef.current)) {
              // User finished speaking -> flush latest screen/camera keyframe immediately so MOSS
              // combines speech + latest screen in ONE reply instead of double-replying!
              localVoiceActiveRef.current = false;
              videoDeferredDuringSpeechRef.current = false;
              screenCapRef.current?.forceKeyFrame?.();
              cameraCapRef.current?.forceKeyFrame?.();
            }
            break;
          }

          case "transcript.input":
            setUserSubtitle(msg.text);
            if (msg.done && msg.text) {
              latestInputTranscriptRef.current = msg.text;
              appendChat("user", msg.text);
            }
            break;

          case "transcript.output":
            setAiSubtitle(msg.text);
            if (msg.done && msg.text) {
              appendChat("ai", msg.text);
              if (msg.runId) {
                const audit = turnAuditByRunRef.current.get(msg.runId) ?? { runId: msg.runId };
                audit.finalTranscript = msg.text;
                turnAuditByRunRef.current.set(msg.runId, audit);
              }
            }
            break;

          case "response.started":
            dropPrerollHold(msg.runId);
            prerollReleasedRunsRef.current.delete(msg.runId);
            cancelledRunsRef.current.delete(msg.runId);
            completedSentRunsRef.current.delete(msg.runId);
            stoppedSentRunsRef.current.delete(msg.runId);
            interruptDispatchedRunsRef.current.delete(msg.runId);
            audioDoneRunsRef.current.delete(msg.runId);
            renderCompleteRunsRef.current.delete(msg.runId);
            finalChunkSeenRunsRef.current.delete(msg.runId);
            sentChunkIdsByRunRef.current.delete(msg.runId);
            receivedChunksByRunRef.current.set(msg.runId, 0);
            completedChunksByRunRef.current.set(msg.runId, 0);
            expectedChunksByRunRef.current.delete(msg.runId);
            pendingSegmentsByRunRef.current.set(msg.runId, 0);
            decodingByRunRef.current.set(msg.runId, 0);
            runTurnIdRef.current.set(msg.runId, msg.turnId);
            turnAuditByRunRef.current.set(msg.runId, {
              runId: msg.runId,
              inputTranscript: latestInputTranscriptRef.current || undefined,
              videoSceneVersion: videoSceneVersionRef.current,
              videoFrameHash: videoFrameHashRef.current || undefined,
              lastKeyframeTs: lastKeyframeTsRef.current || undefined,
            });
            break;

          case "response.audio.done": {
            audioDoneRunsRef.current.add(msg.runId);
            if (msg.turnId) runTurnIdRef.current.set(msg.runId, msg.turnId);
            if (typeof msg.totalChunks === "number") {
              expectedChunksByRunRef.current.set(msg.runId, msg.totalChunks);
            }
            if (msg.renderComplete === true) {
              renderCompleteRunsRef.current.add(msg.runId);
              audioRef.current?.markTurnEnding?.(msg.runId);
              flushPrerollHold(msg.runId);
            }
            maybeCompleteRun(msg.runId, msg.turnId);
            break;
          }

          case "response.interrupt": {
            const t0 = performance.now();
            dropPrerollHold(msg.runId || undefined);
            if (localDuckedRef.current) {
              localDuckedRef.current = false;
              localVoiceStreakRef.current = 0;
              falseDuckStreakRef.current = 0;
              audioRef.current?.setDucking?.(false);
              duckTracesRef.current.push({ ts: Date.now(), action: "restore", reason: "confirmed_interrupt" });
            }
            if (msg.runId) {
              cancelledRunsRef.current.add(msg.runId);
            } else {
              globalInterruptEpochRef.current += 1;
            }
            const rawReason = typeof msg.reason === "string" && msg.reason.trim() ? msg.reason.trim() : "unknown";
            const isTimeout = /timeout/i.test(rawReason);
            const isFailure = isTimeout || /fail|error/i.test(rawReason);
            const isUserBargeIn = !isFailure && /barge[-_]?in|user/i.test(rawReason);
            const isServerStop =
              !isFailure &&
              !isUserBargeIn &&
              /^(server|client)$|cancel|supersed|visual|replace/i.test(rawReason);
            const category: "barge-in" | "server" | "failure" | "unknown" = isFailure
              ? "failure"
              : isUserBargeIn
              ? "barge-in"
              : isServerStop
              ? "server"
              : "unknown";
            const srcEvent = msg.sourceEvent || "response.interrupt";
            const alreadyDispatched = Boolean(msg.runId && interruptDispatchedRunsRef.current.has(msg.runId));

            if (!alreadyDispatched) {
              if (msg.runId) {
                interruptDispatchedRunsRef.current.add(msg.runId);
                interruptStartTsRef.current.set(msg.runId, t0);
                const audit = turnAuditByRunRef.current.get(msg.runId) ?? { runId: msg.runId };
                audit.interruptReason = rawReason;
                audit.interruptCategory = category;
                turnAuditByRunRef.current.set(msg.runId, audit);
              }
              if (renderModeRef.current !== "vidu") {
                audioRef.current?.interrupt(msg.runId, msg.turnId);
              }
              if (msg.runId && stageRef.current?.clearRunChunks) {
                stageRef.current.clearRunChunks(msg.runId);
              } else {
                stageRef.current?.clearAllChunks?.();
              }
              const dispatchMs = Number((performance.now() - t0).toFixed(1));
              interruptTracesRef.current.push({
                ts: Date.now(),
                runId: msg.runId,
                reason: rawReason,
                sourceEvent: srcEvent,
                dispatchMs,
              });
              if (interruptTracesRef.current.length > 80) {
                interruptTracesRef.current.splice(0, interruptTracesRef.current.length - 80);
              }

              if (category === "failure") {
                setTelemetry((t) => ({ ...t, playbackErrorCount: t.playbackErrorCount + 1 }));
                const label = isTimeout ? "播放超时" : "播放失败";
                appendChat(
                  "err",
                  `⚠ ${label} (${rawReason} · ${srcEvent}) · 下发停播 ${dispatchMs}ms`
                );
                pushLog(
                  "error",
                  "moss",
                  `⚠ ${label} [${srcEvent} / ${rawReason}] run=${msg.runId.slice(0, 8)} · 下发停播 ${dispatchMs}ms`
                );
              } else if (category === "barge-in") {
                setTelemetry((t) => ({ ...t, bargeInCount: t.bargeInCount + 1 }));
                appendChat(
                  "sys",
                  `⚡ 主动插话打断 (${rawReason} · ${srcEvent}) · 下发停播 ${dispatchMs}ms`
                );
                pushLog(
                  "warn",
                  "moss",
                  `⚡ 主动插话 [${srcEvent} / ${rawReason}] run=${msg.runId.slice(0, 8)} · 下发停播 ${dispatchMs}ms`
                );
              } else if (category === "server") {
                setTelemetry((t) => ({ ...t, serverStopCount: t.serverStopCount + 1 }));
                appendChat(
                  "sys",
                  `🔄 服务端换答/停止 (${rawReason} · ${srcEvent}) · 下发停播 ${dispatchMs}ms`
                );
                pushLog(
                  "info",
                  "moss",
                  `🔄 服务端停止 [${srcEvent} / ${rawReason}] run=${msg.runId.slice(0, 8)} · 下发停播 ${dispatchMs}ms`
                );
              } else {
                setTelemetry((t) => ({ ...t, unknownStopCount: t.unknownStopCount + 1 }));
                appendChat(
                  "sys",
                  `⏹ 未知原因停止 (${rawReason} · ${srcEvent}) · 下发停播 ${dispatchMs}ms`
                );
                pushLog(
                  "warn",
                  "moss",
                  `⏹ 未知原因停止 [${srcEvent} / ${rawReason}] run=${msg.runId.slice(0, 8)} · 下发停播 ${dispatchMs}ms`
                );
              }
            } else {
              pushLog(
                "info",
                "moss",
                `[同话轮附加停止事件] ${srcEvent} (${rawReason}) run=${msg.runId.slice(0, 8)}`
              );
            }
            break;
          }

          case "response.ended": {
            const rawStatus = msg.rawStatus !== undefined ? msg.rawStatus : msg.status;
            const audit = turnAuditByRunRef.current.get(msg.runId) ?? { runId: msg.runId };
            audit.rawEndedStatus = rawStatus ?? null;
            turnAuditByRunRef.current.set(msg.runId, audit);
            const displayStatus = rawStatus ?? "missing";
            const label =
              displayStatus === "completed"
                ? `MOSS 生成结束 (completed) [run=${msg.runId.slice(0, 8)}]`
                : `MOSS 话轮结束 (rawStatus=${displayStatus}) [run=${msg.runId.slice(0, 8)}]`;
            pushLog(displayStatus === "completed" ? "info" : "warn", "moss", label);
            break;
          }

          case "stage.control": {
            const st = msg.state;
            if (st.fit === "9x16" || st.fit === "fill") setBroadcastFit(st.fit);
            if (typeof st.showAiLabel === "boolean") setShowDouyinAiBadge(st.showAiLabel);
            if (typeof st.showHud === "boolean") setBroadcastShowHudState(st.showHud);
            // Dedicated source pages (/stage, broadcast=1, present=1) are always pure output; ignore stale
            // presenting:false so leftover server state can never kick the capture window back to the console.
            if (typeof st.presenting === "boolean" && !isDedicatedStageLocation(window.location)) {
              setPresenting(st.presenting);
              if (!st.presenting) setCleanMode(false);
            }
            if (st.lastCommand === "resubscribe") {
              viduRtcRef.current?.resubscribe?.();
              pushLog("info", "web", "🎛 导播后台触发：重新拉取微度实时画面");
            } else if (st.lastCommand === "hangup") {
              sendControl({ type: "session.stop" });
              audioRef.current?.stopMic?.();
              audioRef.current?.clearPlayback?.();
              viduRtcRef.current?.leave?.().catch(() => {});
              pushLog("warn", "web", "🎛 导播后台触发：远程安全下播");
            }
            break;
          }

          case "session.closed":
            closeViduPcmMonitor();
            if (msg.usage) setUsage(msg.usage);
            mossStateRef.current = "idle";
            setMossState("idle");
            audioRef.current?.stopMic?.();
            stopAllVideo();
            viduRtcRef.current?.leave?.().catch(() => {});
            break;

          case "telemetry":
            if (msg.data.activeTurnMode === "voice-fallback" && msg.data.activeTurnFallbackReason) {
              setLastFallbackInfo({
                reason: msg.data.activeTurnFallbackReason,
                ts: msg.data.activeTurnFallbackAtTs || Date.now(),
              });
            } else if (msg.data.activeTurnMode === "avatar-gpu" || msg.data.activeTurnMode === "voice-direct") {
              setLastFallbackInfo(null);
            }
            setTelemetry((prev) => ({
              ...prev,
              mossRttMs: msg.data.mossRttMs ?? prev.mossRttMs,
              avatarRttMs: msg.data.avatarRttMs ?? prev.avatarRttMs,
              avatarInferMs: msg.data.avatarInferMs ?? prev.avatarInferMs,
              avatarEncodeMs: msg.data.encodeMs ?? prev.avatarEncodeMs,
              avatarRtf: msg.data.avatarRtf ?? prev.avatarRtf,
              avatarFps: msg.data.avatarFps ?? prev.avatarFps,
              interruptFlushMs: msg.data.interruptFlushMs ?? prev.interruptFlushMs,
              chunkGapMs: msg.data.chunkGapMs ?? prev.chunkGapMs,
              payloadKb: msg.data.payloadKb ?? prev.payloadKb,
              activeTurnMode: msg.data.activeTurnMode ?? prev.activeTurnMode,
              activeTurnGpuChunks: msg.data.activeTurnGpuChunks ?? prev.activeTurnGpuChunks,
              activeTurnFallbackReason: msg.data.activeTurnFallbackReason ?? prev.activeTurnFallbackReason,
              activeTurnFallbackAtTs: msg.data.activeTurnFallbackAtTs ?? prev.activeTurnFallbackAtTs,
            }));
            break;

          case "log":
            pushLog(msg.level, msg.source, msg.message);
            break;
        }
      };

      ws.onclose = () => {
        closeViduPcmMonitor();
        const wasActive = mossStateRef.current !== "idle";
        setGwConnected(false);
        // Critical P0 fix (Case H): immediately clear ready state, stop mic/screen/camera,
        // flush audio playback, and reset call button when browser<->gateway WS drops!
        mossStateRef.current = "idle";
        userSpeakingRef.current = false;
        localVoiceActiveRef.current = false;
        videoDeferredDuringSpeechRef.current = false;
        setMossState("idle");
        setMossSessionId("");
        setStandbyState({ paused: false });
        setUserSpeaking(false);
        setAiPlaying(false);
        dropPrerollHold();
        audioRef.current?.stopMic?.();
        stopAllVideo();
        audioRef.current?.clearPlayback?.();
        stageRef.current?.clearAllChunks?.();
        viduRtcRef.current?.leave?.().catch(() => {});
        setViduRtcState({
          joined: false,
          remoteOnline: false,
          remoteVideoSubscribed: false,
          firstFrameRendered: false,
          waitingTimeout: false,
          needsAudioClick: false,
          audioPlaybackState: "idle",
          videoWidth: 0,
          videoHeight: 0,
          presentedFrames: 0,
          decodedFrames: 0,
          videoBytesReceived: 0,
          placeholderFramesSkipped: 0,
          blackFramesSkipped: 0,
          partialJoinRecovered: false,
          lastError: "",
        });
        setViduActions({ active: null, queued: [], recent: [] });
        if (wasActive) {
          appendChat("err", "⚠ 与本机网关连接已断开，已自动停止麦克风/屏幕/摄像头采集，请等待重连后重新开始");
          pushLog("warn", "web", "网关 WS 断开：已释放麦克风与视频采集并重置会话状态");
        }
        if (!disposed && typeof setTimeout === "function") {
          reconnectTimer = setTimeout(connectGw, 2000) as unknown as number;
        }
      };
    };

    connectGw();

    return () => {
      disposed = true;
      closeViduPcmMonitor();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (giftToastTimerRef.current !== null && typeof clearTimeout === "function") {
        clearTimeout(giftToastTimerRef.current);
      }
      if (enterRibbonTimerRef.current !== null && typeof clearTimeout === "function") {
        clearTimeout(enterRibbonTimerRef.current);
      }
      if (typeof clearTimeout === "function") {
        for (const t of demoSequenceTimersRef.current) clearTimeout(t);
        demoSequenceTimersRef.current = [];
      }
      ws?.close();
      void localRtmpRef.current?.stop();
      stopAllVideo();
      viduRtcRef.current?.leave?.().catch(() => {});
      disposeLocAvatarPlayback();
      audio.dispose();
      stageRef.current?.stop();
      stageRef.current = null;
    };
  }, []);

  const stopAllVideo = () => {
    if (screenCapRef.current) {
      screenCapRef.current.stop();
      screenCapRef.current = null;
      setScreenActive(false);
    }
    if (cameraCapRef.current) {
      cameraCapRef.current.stop();
      cameraCapRef.current = null;
      setCameraActive(false);
    }
  };

  const handleConnect = async (overrideRenderMode?: RenderMode) => {
    if (connectInFlightRef.current) return;
    connectInFlightRef.current = true;
    autoStartAttemptedRef.current = true;
    try {
      setUsage(null);
      setUserSubtitle("");
      setAiSubtitle("");
      falseDuckStreakRef.current = 0;
      // Hard front-end scene invariant: 1V1 supports private-GPU "avatar" or "voice", NEVER Vidu!
      const locAvatarMode = resolveBackendForMode(appModeRef.current) === "locavatar";
      const requestedMode = overrideRenderMode ?? renderModeRef.current;
      const effectiveRenderMode: RenderMode = locAvatarMode
        ? "avatar"
        : appModeRef.current === "1v1" && requestedMode === "vidu"
        ? "avatar"
        : requestedMode;
      closeViduPcmMonitor();
      const useViduPcmMonitor = isSourceWindow && effectiveRenderMode === "vidu" && viduPcmMonitorEnabled;
      viduPcmRequestedRef.current = useViduPcmMonitor;
      const effectiveLeadMs =
        effectiveRenderMode === "vidu" || effectiveRenderMode === "avatar" ? 4000 : 1500;
      const startConfig: PersonaConfig =
        overrideRenderMode !== undefined
          ? { ...persona, deliveryLeadMs: effectiveLeadMs }
          : persona;
      if (effectiveRenderMode !== renderModeRef.current || overrideRenderMode !== undefined) {
        applySceneAndRenderMode(appModeRef.current, effectiveRenderMode);
      }
      setLastFallbackInfo(null);
      if (effectiveRenderMode === "vidu") {
        if (!hasViduKey) {
          pushLog("error", "web", "未配置 VIDU_API_KEY，无法使用微度实时渲染");
          return;
        }
        if (useViduPcmMonitor) {
          const deviceId = selectedAudioOutputIdRef.current;
          try {
            const monitor = await ViduPcmMonitor.open(deviceId, viduPcmDelayMs, () => {
              setAudioOutputStatus({ tone: "err", text: "输出设备发生变化，PCM 已静音。重新选择声卡后再启动。" });
            });
            if (deviceId !== selectedAudioOutputIdRef.current || wsRef.current?.readyState !== WebSocket.OPEN) {
              monitor.close();
              throw new Error("选择的声卡或本地连接已变化");
            }
            viduPcmMonitorRef.current = monitor;
            setAudioOutputStatus({ tone: "ok", text: "已验证定向 PCM 输出，微度 RTC 仅订阅画面" });
          } catch (err) {
            setAudioOutputStatus({ tone: "err", text: `未启动 PCM：${String(err)}` });
            return;
          }
        }
        // Synchronously unlock <video> audio autoplay INSIDE the user click gesture (zero click-to-unmute banner!)
        primeViduVideoElementOnClick(viduVideoRef.current);
        if (viduRtcRef.current?.primeFromUserGesture && viduVideoRef.current) {
          viduRtcRef.current.primeFromUserGesture(viduVideoRef.current);
        }
        viduLifecycleRef.current = { createdTs: Date.now() };
        pushLog("info", "web", `▶ 启动微度 ${viduModel} 实时渲染 + MOSS-Live 1.1（按秒计费，挂断自动停表）`);
        appendChat("sys", `▶ 正在建立微度 ${viduModel} 实时渲染与 MOSS-Live 1.1 连接…`);
      } else if (appModeRef.current === "1v1") {
        // Enter full-screen immersive phone call view automatically when dialing 1V1!
        setCleanMode(true);
      }
      if (locAvatarMode) {
        pushLog(
          "info",
          "web",
          `▶ 启动 LocAvatar 会话 (${appModeRef.current === "live" ? "直播间" : "1V1"} · Vidu S3 内核 · AI 合成)`
        );
      } else if (effectiveRenderMode === "voice") {
        pushLog("info", "web", `▶ 启动 MOSS-Live 1.1 纯语音直连 (${startConfig.model}, lead=${startConfig.deliveryLeadMs ?? 1500}ms)`);
      } else if (effectiveMode === "avatar-mock") {
        pushLog("warn", "web", "⚠ 当前使用本地 Mock 占位启动通话（无真实 4090/5090 口型）");
        appendChat("sys", "⚠ 当前实际模式：本地 Mock 占位（非真实云端 GPU）");
      } else if (effectiveMode === "voice-fallback") {
        const why = !avatarServer.connected
          ? "GPU 离线"
          : avatarServer.bindState === "binding"
          ? "当前角色正在绑定"
          : avatarServer.bindState === "error"
          ? "角色绑定失败"
          : "角色尚未就绪";
        pushLog("warn", "web", `⚠ 实时数字人当前暂不可用（${why}），将先降级纯语音并在就绪后下一话轮恢复视频`);
        appendChat("sys", `⚠ 视频暂不可用（${why}）：将先以纯语音通话，待 GPU 绑定就绪后下一话轮自动恢复视频`);
      } else if (effectiveMode === "avatar-gpu") {
        pushLog(
          "info",
          "web",
          `✓ 启动 1V1 实时数字人视频通话 (${avatarServer.gpu} · 角色 ${avatarServer.boundAvatarId || selectedAvatar})`
        );
      }
      if (locAvatarMode) {
        await startLocAvatarSession();
      } else {
        setLocAvatarVideoVisible(false);
      }
      const locAvatarLiveMicOff = locAvatarMode && appModeRef.current === "live";
      if (isSourceWindow || locAvatarLiveMicOff) {
        audioRef.current?.stopMic();
        await audioRef.current?.ensurePlayer();
        setMicMuted(true);
        if (locAvatarLiveMicOff && !isSourceWindow) {
          pushLog("info", "web", "直播模式使用 LocAvatar 内置拾音，已自动关闭浏览器麦克风以避免回声与抢话");
        }
      } else {
        await audioRef.current?.startMic();
        setMicMuted(false);
      }
      const composedRtmp = combineRtmpServerAndKey(viduRtmpUrl, viduRtmpKey);
      const rtmpList =
        rtmpPushEngine === "vidu"
          ? rtmpUseEnv && rtmpEnvInfo.hasEnvRtmp
            ? ["__ENV__"]
            : composedRtmp
            ? [composedRtmp]
            : undefined
          : undefined;
      sendControl({
        type: "session.start",
        appMode: appModeRef.current,
        config: startConfig,
        renderMode: effectiveRenderMode,
        avatarId: selectedAvatar,
        enableVideo: true,
        customAvatarBase64: customAvatarB64Ref.current,
        viduPcmMonitor: useViduPcmMonitor || undefined,
        viduConfig:
          effectiveRenderMode === "vidu"
            ? {
                model: viduModel,
                resolution: viduResolution,
                avatarId: selectedViduAvatarId || undefined,
                enableActionLib: true,
                rtmpUrls: rtmpList,
              }
            : undefined,
        locavatar: locAvatarMode
          ? {
              language: persona.replyLanguage === "en" ? "en" : "zh",
              systemPrompt:
                [persona.name ? `你是${persona.name}。` : "", persona.prompt || "", persona.instructions || ""]
                  .filter((s) => s && s.trim())
                  .join("\n")
                  .trim() || undefined,
            }
          : undefined,
      });
      if (isSourceWindow || locAvatarLiveMicOff) sendControl({ type: "mic.state", enabled: false });
    } catch (err) {
      closeViduPcmMonitor();
      audioRef.current?.stopMic?.();
      pushLog("error", "web", `麦克风启动失败: ${String(err)}`);
    } finally {
      connectInFlightRef.current = false;
    }
  };

  const handleExportDiagnostics = async () => {
    try {
      const res = await apiFetch("/api/diagnostics");
      const gwDiag = await res.json();
      const payload = {
        exportedAt: new Date().toISOString(),
        appMode,
        effectiveMode,
        renderMode,
        saved1v1Preference: saved1v1ModeRef.current,
        selectedAvatar,
        speakingVideoVisible,
        lastFallbackInfo,
        avatarServer,
        viduStatus,
        viduRtcState,
        viduLifecycle: viduLifecycleRef.current,
        viduActions,
        liveStats,
        idleChatterSec,
        telemetry,
        interruptTraces: interruptTracesRef.current,
        underrunTraces: underrunTracesRef.current,
        underrunSnapshots: underrunSnapshotsRef.current,
        duckTraces: duckTracesRef.current,
        videoKeyframeTraces: videoKeyframeTracesRef.current,
        turnAudits: Array.from(turnAuditByRunRef.current.values()),
        playerCompletedTsByRun: Object.fromEntries(playerCompletedTsByRunRef.current.entries()),
        gateway: gwDiag,
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `momo-diagnostics-${Date.now()}.json`;
      a.click();
      URL.revokeObjectURL(url);
      pushLog("info", "web", "已导出本轮复测诊断 JSON（含 MOSS 双向追踪与句中/末尾见底分类）");
    } catch (err) {
      pushLog("error", "web", `导出诊断失败: ${String(err)}`);
    }
  };

  const handleHangup = () => {
    closeViduPcmMonitor();
    if (typeof clearTimeout === "function") {
      for (const t of demoSequenceTimersRef.current) clearTimeout(t);
      demoSequenceTimersRef.current = [];
    }
    dropPrerollHold();
    stopAllVideo();
    audioRef.current?.stopMic?.();
    audioRef.current?.clearPlayback?.();
    stageRef.current?.clearAllChunks?.();
    viduRtcRef.current?.leave?.().catch(() => {});
    resetLocAvatarPlayback();
    sendControl({ type: "session.stop" });
  };

  const applySceneAndRenderMode = (targetAppMode: AppMode, requestedRender: RenderMode) => {
    // Single source of truth: compute appMode, renderMode, and deliveryLeadMs atomically (zero stale closure!)
    // Hard boundary: 1V1 allows private-GPU "avatar" or "voice", NEVER Vidu!
    const resolvedRender: RenderMode =
      targetAppMode === "1v1" && requestedRender === "vidu" ? saved1v1ModeRef.current : requestedRender;
    const resolvedLeadMs = resolvedRender === "vidu" || resolvedRender === "avatar" ? 4000 : 1500;
    appModeRef.current = targetAppMode;
    renderModeRef.current = resolvedRender;
    if (targetAppMode === "1v1" && (resolvedRender === "avatar" || resolvedRender === "voice")) {
      saved1v1ModeRef.current = resolvedRender;
      save1v1RenderMode(resolvedRender);
    }
    setAppMode(targetAppMode);
    setRenderMode(resolvedRender);
    const resolvedBackend = resolveBackendForMode(targetAppMode);
    brainBackendRef.current = resolvedBackend;
    setBrainBackend(resolvedBackend);
    setPersona((p) => ({ ...p, deliveryLeadMs: resolvedLeadMs }));
    sendControl({ type: "render.mode", mode: resolvedRender });
    return { resolvedRender, resolvedLeadMs };
  };

  const handleSwitchAppMode = (nextMode: AppMode) => {
    if (nextMode === appModeRef.current) return;
    // Critical P0 fix: never switch scene label while a live/creating session is still running!
    const hasRunningSession =
      mossStateRef.current !== "idle" ||
      viduStatus.phase === "live" ||
      viduStatus.phase === "creating" ||
      viduStatus.phase === "connecting";
    if (hasRunningSession) {
      handleHangup();
      pushLog("warn", "web", `切换至${nextMode === "live" ? "直播间" : "个人 1V1"}前已自动挂断原会话并触发停表`);
      appendChat("sys", `已安全结束原会话并切换至${nextMode === "live" ? "直播间" : "个人 1V1"}模式`);
    }
    if (nextMode === "live") {
      // Enter Live Room ready on the Vidu Video Live preview page when key is present (0 billing until Start clicked!),
      // with "仅语音彩排 (0 积分)" placed right alongside it in both dock and panel!
      setActiveTab("live");
      setShowStageDanmaku(true);
      applySceneAndRenderMode(
        "live",
        resolveBackendForMode("live") === "locavatar" ? "avatar" : hasViduKeyRef.current ? "vidu" : "voice"
      );
      if (!PERSONA_PRESETS.find((p) => p.key === activeSceneKey)?.isLivePlay) {
        applyScenePreset(PERSONA_PRESETS[0]);
      }
      // Free background pre-upload of current portrait so cold-start Vidu launch skips upload latency/failures!
      prewarmViduAvatar(selectedAvatarRef.current, customAvatarB64Ref.current);
      if (hasViduKeyRef.current) {
        refreshViduCredits(false);
        const foundCloud = viduCloudAvatars.find((a) => a.id === selectedViduAvatarId);
        if (foundCloud?.previewUrl || foundCloud?.imageUri) {
          stageRef.current?.setFallbackImageUrl(foundCloud.previewUrl || foundCloud.imageUri || "");
        }
      }
    } else {
      // Returning to Personal 1V1 restores user's saved 1V1 preference ("avatar" or "voice"), NEVER Vidu!
      setActiveTab("runtime");
      setShowStageDanmaku(false);
      setLiveAtmosphereOn(false);
      applySceneAndRenderMode("1v1", saved1v1ModeRef.current);
      if (selectedViduAvatarId) {
        stageRef.current?.setFallbackImageUrl(
          customAvatarB64Ref.current
            ? `data:image/jpeg;base64,${customAvatarB64Ref.current}`
            : `/assets/${encodeURIComponent(selectedAvatarRef.current)}`
        );
      }
    }
  };

  useEffect(() => {
    handleConnectRef.current = handleConnect;
  });

  // /stage?autostart=1: auto-resume the LocAvatar live session when the tab becomes visible again.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;
      if (!urlOptsRef.current.autostart || !urlOptsRef.current.broadcast) return;
      if (!autoStartAttemptedRef.current) return;
      if (resolveBackendForMode(appModeRef.current) !== "locavatar") return;
      const state = mossStateRef.current;
      if (state === "ready" || state === "connecting") return;
      if (connectInFlightRef.current) return;
      if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return;
      pushLog("info", "web", "页面重新可见，自动恢复 LocAvatar 直播会话");
      void handleConnectRef.current?.();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, []);

  const handleRecheckViduStop = () => {
    sendControl({ type: "vidu.recheck", liveId: viduStatus.liveId || viduStatus.lastLiveId });
    pushLog("info", "vidu", "正在重新向微度平台核验停表终态…");
  };

  const handleRetryViduStop = () => {
    sendControl({ type: "vidu.stop", reason: "manual_retry_stop" });
    pushLog("warn", "vidu", "正在重新发送微度挂断并核验终态…");
  };

  const handleViduAction = (text: string, priority?: "high" | "normal") => {
    const trimmed = text.trim();
    if (!trimmed) return;
    sendControl({ type: "vidu.action", text: trimmed, priority });
  };

  const handleViduCancelQueuedActions = () => {
    sendControl({ type: "vidu.action.cancel_queued" });
  };

  const handleViduInterrupt = () => {
    viduPcmMonitorRef.current?.interrupt();
    sendControl({ type: "vidu.interrupt" });
  };

  const handleIdleChatterChange = (sec: number) => {
    setIdleChatterSec(sec);
    sendControl({ type: "live.idle_config", idleChatterSec: sec });
    pushLog("info", "web", sec > 0 ? `🎙 已开启直播冷场自动暖场（静默 ${sec} 秒自动接话）` : "🎙 已关闭冷场自动暖场");
  };

  const handleRunLiveDemoSequence = () => {
    if (typeof clearTimeout === "function") {
      for (const t of demoSequenceTimersRef.current) clearTimeout(t);
      demoSequenceTimersRef.current = [];
    }
    setShowStageDanmaku(true);
    pushLog("info", "web", "🔥 启动直播间互动演示连招（进场迎宾 → 礼物比心连击 → 醒目留言 SC）");
    handleSendDanmaku({
      user: "清风徐来",
      content: "哈喽苏晚，挥挥手打个招呼呀！",
      danmakuType: "chat",
    });
    if (typeof setTimeout === "function") {
      demoSequenceTimersRef.current.push(
        setTimeout(() => {
          handleSendDanmaku({
            user: "星河入梦",
            content: "送出 3 个浪漫比心",
            danmakuType: "gift",
            gift: "浪漫比心",
            count: 3,
          });
        }, 1600),
        setTimeout(() => {
          handleSendDanmaku({
            user: "品牌体验官",
            content: "这套全双工实时数字人直播太自然了，支持定制品牌专属主播吗？",
            danmakuType: "superchat",
          });
        }, 4200)
      );
    }
  };

  const handleToggleMic = async () => {
    if (isSourceWindow) {
      if (openingMicRef.current) return;
      if (!micMuted) {
        audioRef.current?.stopMic();
        setMicMuted(true);
        sendControl({ type: "mic.state", enabled: false });
        return;
      }
      const audio = audioRef.current;
      if (!audio || mossStateRef.current !== "ready") return;
      openingMicRef.current = true;
      try {
        await audio.startMic();
        if (audioRef.current !== audio || mossStateRef.current !== "ready") {
          audio.stopMic();
          return;
        }
        setMicMuted(false);
        sendControl({ type: "mic.state", enabled: true });
      } catch (err) {
        audio.stopMic();
        pushLog("error", "web", `麦克风启动失败: ${String(err)}`);
      } finally {
        openingMicRef.current = false;
      }
      return;
    }
    const next = !micMuted;
    setMicMuted(next);
    audioRef.current?.setMicMuted(next);
    sendControl({ type: "mic.state", enabled: !next });
  };

  const handleToggleVideo = async (source: "screen" | "camera") => {
    const isScreen = source === "screen";
    const active = isScreen ? screenActive : cameraActive;
    const capRef = isScreen ? screenCapRef : cameraCapRef;

    if (active) {
      capRef.current?.stop();
      capRef.current = null;
      if (isScreen) setScreenActive(false);
      else setCameraActive(false);
      if (!screenCapRef.current && !cameraCapRef.current && pipVideoRef.current) {
        pipVideoRef.current.srcObject = null;
      }
      sendControl({ type: "video.state", source, enabled: false });
      return;
    }

    if (mossState !== "ready") {
      pushLog("warn", "web", "请先点击开始通话连上 MOSS-Live 再开启画面");
      return;
    }

    const vcfg = videoConfigRef.current || {
      codec: "vp8",
      fps: 10,
      bitrate_kbps: 800,
      keyframe_interval_ms: 10000,
      max_long_side: 960,
    };

    try {
      const cap = new VideoStreamCapture({
        source,
        getCaptureSamples: () => audioRef.current?.captureSamples ?? 0,
        isSpeechActive: () =>
          userSpeakingRef.current ||
          (localVoiceActiveRef.current && Date.now() - lastLocalVoiceTsRef.current < 450),
        onPacket: (pkt, meta) => {
          if (mossStateRef.current !== "ready" || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
            return;
          }
          const now = Date.now();
          if (meta) {
            if (meta.sceneVersion !== videoSceneVersionRef.current) {
              videoSceneVersionRef.current = meta.sceneVersion;
              setActiveVideoSceneVer(meta.sceneVersion);
            }
            if (meta.frameHash && meta.frameHash !== videoFrameHashRef.current) {
              videoFrameHashRef.current = meta.frameHash;
              setActiveVideoFrameHash(meta.frameHash);
            }
          }
          const speechActive =
            userSpeakingRef.current ||
            (localVoiceActiveRef.current && now - lastLocalVoiceTsRef.current < 450);
          if (speechActive) {
            // Allow visual-change burst keyframes AND periodic speech keyframes (>=300ms apart)
            // through during speech so MOSS's 300ms vision sampler always captures updated screens!
            const allowSpeechKey =
              Boolean(meta?.keyFrame) &&
              (Boolean(meta?.changed) ||
                Boolean(meta?.refreshBurst) ||
                now - lastSpeechKeyframeSentTsRef.current >= 400) &&
              now - lastSpeechKeyframeSentTsRef.current >= 300;
            if (allowSpeechKey && meta) {
              lastSpeechKeyframeSentTsRef.current = now;
              lastKeyframeTsRef.current = now;
              videoKeyframeTracesRef.current.push({
                ts: now,
                source,
                sceneVersion: meta.sceneVersion,
                frameHash: meta.frameHash,
                captureSamples16k: meta.captureSamples16k,
                duringSpeech: true,
                changed: Boolean(meta.changed),
                refreshBurst: Boolean(meta.refreshBurst),
              });
              if (videoKeyframeTracesRef.current.length > 160) {
                videoKeyframeTracesRef.current.splice(0, videoKeyframeTracesRef.current.length - 160);
              }
              sendControl({
                type: "video.scene_meta",
                source,
                sceneVersion: meta.sceneVersion,
                frameHash: meta.frameHash,
                changed: Boolean(meta.changed),
                keyFrame: true,
                refreshBurst: Boolean(meta.refreshBurst),
                captureSamples16k: meta.captureSamples16k,
                ts: now,
              });
              wsRef.current.send(pkt);
              return;
            }
            videoDeferredDuringSpeechRef.current = true;
            return;
          }
          if (meta && (meta.keyFrame || meta.changed)) {
            lastKeyframeTsRef.current = now;
            videoKeyframeTracesRef.current.push({
              ts: now,
              source,
              sceneVersion: meta.sceneVersion,
              frameHash: meta.frameHash,
              captureSamples16k: meta.captureSamples16k,
              duringSpeech: false,
              changed: Boolean(meta.changed),
              refreshBurst: Boolean(meta.refreshBurst),
            });
            if (videoKeyframeTracesRef.current.length > 160) {
              videoKeyframeTracesRef.current.splice(0, videoKeyframeTracesRef.current.length - 160);
            }
            sendControl({
              type: "video.scene_meta",
              source,
              sceneVersion: meta.sceneVersion,
              frameHash: meta.frameHash,
              changed: Boolean(meta.changed),
              keyFrame: Boolean(meta.keyFrame),
              refreshBurst: Boolean(meta.refreshBurst),
              captureSamples16k: meta.captureSamples16k,
              ts: now,
            });
          }
          wsRef.current.send(pkt);
        },
        onEnded: () => {
          if (isScreen) setScreenActive(false);
          else setCameraActive(false);
          if (!screenCapRef.current && !cameraCapRef.current && pipVideoRef.current) {
            pipVideoRef.current.srcObject = null;
          }
          sendControl({ type: "video.state", source, enabled: false });
        },
      });
      await cap.start(vcfg, pipVideoRef.current);
      capRef.current = cap;
      sendControl({ type: "video.state", source, enabled: true });
      if (isScreen) setScreenActive(true);
      else setCameraActive(true);
      pushLog("info", "web", `已开启${isScreen ? "屏幕共享" : "摄像头"} (${vcfg.codec} @ ${vcfg.fps}fps · 抽帧 ${persona.videoIntervalMs ?? 500}ms)`);
    } catch (err) {
      pushLog("error", "web", `开启画面失败: ${String(err)}`);
    }
  };

  const handleRefreshVisionFrame = () => {
    screenCapRef.current?.forceKeyFrame?.();
    cameraCapRef.current?.forceKeyFrame?.();
    pushLog(
      "info",
      "web",
      `📸 已手动刷新最新视觉关键帧 (v${videoSceneVersionRef.current} · #${videoFrameHashRef.current || "00000000"})`
    );
  };

  const handleRenderMode = (mode: RenderMode) => {
    applySceneAndRenderMode(appModeRef.current, mode);
  };

  const handleIdleMode = (mode: IdleDisplayMode) => {
    setIdleMode(mode);
    stageRef.current?.setIdleMode?.(mode);
  };

  const handleSelectAvatar = (id: string, customBase64?: string) => {
    avatarSwitchEpochRef.current += 1;
    dropPrerollHold();
    setSelectedAvatar(id);
    selectedAvatarRef.current = id;
    customAvatarB64Ref.current = customBase64;
    // Clear previous character's idle/speaking frames immediately to eliminate cross-character ghosting!
    stageRef.current?.clearForAvatarSwitch?.();
    if (!customBase64) {
      stageRef.current?.setFallbackImageUrl(`/assets/${encodeURIComponent(id)}`);
      const matched = avatars.find((a) => a.id === id);
      stageRef.current?.setIdleVideoUrl?.(matched?.idleVideoUrl ?? null);
      if (!matched?.idleVideoUrl && idleMode === "video") {
        setIdleMode("seamless");
        stageRef.current?.setIdleMode?.("seamless");
      }
      if (matched?.personaKey && mossState !== "ready") {
        const preset = PERSONA_PRESETS.find((p) => p.key === matched.personaKey);
        if (preset) {
          setActiveSceneKey(preset.key);
          setPersona((cur) => ({
            ...cur,
            name: preset.name,
            prompt: preset.prompt,
            instructions: preset.instructions,
            scenarioPreset: preset.scenarioPreset,
            scenarioDescription: preset.scenarioDescription,
            videoIntervalMs: preset.videoIntervalMs,
          }));
        }
      }
    } else {
      stageRef.current?.setIdleVideoUrl?.(null);
    }
    sendControl({
      type: "avatar.select",
      avatarId: id,
      imageBase64: customBase64,
      modelType: avatarModelType,
    });
    if (appModeRef.current === "live") {
      prewarmViduAvatar(id, customBase64);
    }
  };

  const handleUploadAvatar = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    // Reset input value immediately so uploading a DIFFERENT image with the SAME filename ALWAYS triggers onChange!
    e.target.value = "";
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || "");
      const b64 = dataUrl.split(",")[1] || "";
      avatarSwitchEpochRef.current += 1;
      stageRef.current?.clearForAvatarSwitch?.();
      stageRef.current?.setFallbackImageUrl(dataUrl);
      handleSelectAvatar(file.name, b64);
      pushLog("info", "web", `已上传临时形象: ${file.name}（将按图片内容摘要同步绑定至 GPU）`);
    };
    reader.readAsDataURL(file);
  };

  const connectAvatarUrl = (url: string) => {
    const trimmed = url.trim();
    setAvatarUrlInput(trimmed);
    sendControl({ type: "avatar.connect", url: trimmed });
    pushLog("info", "avatar", `正在连接私有 GPU 渲染服务：${trimmed}`);
  };

  const handleRetryAvatarBind = () => {
    sendControl({ type: "avatar.retry_bind" });
    pushLog("info", "avatar", "正在重试绑定当前角色至私有 GPU…");
  };

  const handlePipelineSelfTest = async () => {
    await audioRef.current?.ensurePlayer();
    sendControl({ type: "test.mock_audio", durationSec: 2.4 });
  };

  const applyScenePreset = (preset: ScenePreset) => {
    setActiveSceneKey(preset.key);
    const nextConfig: PersonaConfig = {
      ...persona,
      name: preset.name,
      prompt: preset.prompt,
      instructions: preset.instructions,
      scenarioPreset: preset.scenarioPreset,
      scenarioDescription: preset.scenarioDescription,
      videoIntervalMs: preset.videoIntervalMs,
      ...(preset.voiceId ? { voiceName: preset.voiceId } : {}),
    };
    setPersona(nextConfig);
    if (mossState === "ready") {
      sendControl({ type: "session.update", config: nextConfig });
      pushLog("info", "web", `已热切换直播/互动场景：${preset.label} (scenario=${preset.scenarioPreset})`);
    }
  };

  const handleVoiceChange = (voiceId: string) => {
    setPersona((p) => ({ ...p, voiceName: voiceId }));
    if (mossState === "ready") {
      sendControl({ type: "session.update", config: { voiceName: voiceId } });
      const chosen = voiceOptions.find((v) => v.id === voiceId);
      pushLog("info", "web", `🎙 已热切换音色：${chosen?.name || voiceId}（下轮回答生效）`);
    }
  };

  const handleDesignCustomVoice = async () => {
    if (!voiceDesignPrompt.trim() || voiceDesignBusy) return;
    setVoiceDesignBusy(true);
    setVoiceDesignMsg("正在调用 MOSS 音色设计模型生成定制女声（约 5–12 秒）…");
    try {
      const res = await apiFetch("/api/moss/voices/design", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: voiceDesignName.trim() || "定制女主播",
          instruction: voiceDesignPrompt.trim(),
          input: "晚上好呀，欢迎来到我的直播间，今晚想听我跟你聊点什么呢？",
        }),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        voice?: VoiceOption;
        previewUrl?: string;
        error?: string;
      };
      if (!data.ok || !data.voice) {
        throw new Error(data.error || "音色生成失败");
      }
      setVoiceOptions((prev) => [data.voice!, ...prev.filter((v) => v.id !== data.voice!.id)]);
      setVoiceDesignPreviewUrl(data.previewUrl || "");
      setVoiceDesignMsg(`✓ 已生成并自动选中「${data.voice.name}」，可试听或直接开播！`);
      handleVoiceChange(data.voice.id);
      pushLog("info", "web", `✨ AI 音色设计成功：${data.voice.name} (${data.voice.id.slice(0, 8)})`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setVoiceDesignMsg(`✕ 定制失败：${msg}`);
      pushLog("error", "web", `音色定制失败: ${msg}`);
    } finally {
      setVoiceDesignBusy(false);
    }
  };

  const handleStageSendDanmaku = () => {
    const txt = liveStageInput.trim();
    if (!txt) return;
    handleSendDanmaku({ user: "我(连麦观众)", content: txt, danmakuType: "chat" });
    setLiveStageInput("");
  };

  const handleStageQuickLike = () => {
    setLiveLikeCount((n) => n + 1);
    spawnFloatingHearts(4);
  };

  const handleStageQuickGift = () => {
    handleSendDanmaku({
      user: "榜一大哥",
      content: "送出 3 个浪漫比心",
      danmakuType: "gift",
      gift: "浪漫比心",
      count: 3,
    });
  };

  const handleApplyMoss11Live = () => {
    sendControl({ type: "session.update", config: persona });
    sendControl({
      type: "media.output.configure",
      deliveryLeadMs: persona.deliveryLeadMs,
      speed: persona.speechSpeed,
      volumeDb: persona.volumeDb,
    });
    pushLog(
      "info",
      "web",
      `已下发 1.1 热更新 (scenario=${persona.scenarioPreset ?? "normal"}, lead=${persona.deliveryLeadMs ?? 0}ms, speed=${(persona.speechSpeed ?? 1).toFixed(2)}x)`
    );
  };

  const handleSendDanmaku = (override?: {
    user: string;
    content: string;
    danmakuType?: DanmakuType;
    gift?: string;
    count?: number;
    interrupt?: boolean;
    replyNow?: boolean;
  }) => {
    const user = (override?.user ?? dmUserInput).trim() || "直播间观众";
    const content = (override?.content ?? dmTextInput).trim();
    const danmakuType = override?.danmakuType ?? dmTypeInput;
    if (!content && danmakuType === "chat") return;
    sendControl({
      type: "live.danmaku",
      user,
      content: content || (danmakuType === "gift" ? "送出礼物" : "进入直播间"),
      danmakuType,
      gift: override?.gift ?? (danmakuType === "gift" ? content || "小礼物" : undefined),
      count: override?.count,
      source: "studio",
      interrupt: override?.interrupt ?? dmInterrupt,
      replyNow: override?.replyNow,
    });
    if (!override) setDmTextInput("");
  };

  const handleToggleAutoDanmaku = () => {
    const next = !autoReplyDanmaku;
    setAutoReplyDanmaku(next);
    sendControl({ type: "live.danmaku.config", autoReply: next });
  };

  const handleHostBroadcast = (mode: "speech" | "instructions", text: string, interrupt = false) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    if (mode === "speech") {
      sendControl({ type: "live.speak", speech: trimmed, interrupt });
    } else {
      sendControl({ type: "live.instruct", instructions: trimmed, interrupt });
    }
  };

  const handleCancelResponse = () => {
    sendControl({ type: "live.cancel" });
  };

  const handleCopyWebhookCurl = () => {
    const cmd = `curl -X POST ${liveWebhookUrl} -H "Content-Type: application/json" -d '{"user":"抖音观众","content":"主播晚上好，能介绍一下这个项目吗？","type":"chat"}'`;
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(cmd).then(() => {
        setCopiedWebhook(true);
        if (typeof setTimeout === "function") {
          setTimeout(() => setCopiedWebhook(false), 1800);
        }
      }).catch(() => {});
    }
    pushLog("info", "web", `弹幕 Webhook 地址：${liveWebhookUrl}`);
  };

  const handleStandbyPresetChange = (val: string) => {
    if (val === "off") {
      setPersona((p) => ({ ...p, idleTimeoutS: 0, wakePolicy: "none" }));
    } else if (val === "speech-15") {
      setPersona((p) => ({ ...p, idleTimeoutS: 15, wakePolicy: "speech" }));
    } else if (val === "vision-15") {
      setPersona((p) => ({ ...p, idleTimeoutS: 15, wakePolicy: "speech_and_vision" }));
    } else if (val === "speech-30") {
      setPersona((p) => ({ ...p, idleTimeoutS: 30, wakePolicy: "speech" }));
    }
  };

  const standbySelectValue =
    !persona.idleTimeoutS || persona.idleTimeoutS < 5
      ? "off"
      : persona.wakePolicy === "speech_and_vision"
      ? "vision-15"
      : persona.idleTimeoutS >= 25
      ? "speech-30"
      : "speech-15";

  const isLive = mossState === "ready";
  const isBusy =
    mossState === "connecting" ||
    mossState === "closing" ||
    viduStatus.phase === "creating" ||
    viduStatus.phase === "connecting" ||
    viduStatus.phase === "stopping";
  const showViduVideo = renderMode === "vidu" && (viduStatus.phase === "live" || viduRtcState.firstFrameRendered);
  const viduVideoVisible = (showViduVideo && viduRtcState.firstFrameRendered) || locAvatarVideoVisible;
  const refreshAudioOutputDevices = async (requestPermission = false) => {
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.enumerateDevices) return;
    try {
      if (requestPermission && navigator.mediaDevices.getUserMedia) {
        const tmp = await navigator.mediaDevices.getUserMedia({ audio: true });
        tmp.getTracks().forEach((t) => t.stop());
      }
      const all = await navigator.mediaDevices.enumerateDevices();
      const outs = all
        .filter((d) => d.kind === "audiooutput")
        .map((d, idx) => ({
          deviceId: d.deviceId,
          label: d.label || (d.deviceId === "default" ? "系统默认输出" : `音频输出设备 ${idx + 1}`),
        }));
      setAudioOutputDevices(outs);

      // Auto-select by URL param ?audioSink=BlackHole if specified
      const sp = new URLSearchParams(window.location.search);
      const hint = (sp.get("audioSink") || "").trim().toLowerCase();
      if (hint) {
        const matched = outs.find((o) => o.label.toLowerCase().includes(hint));
        if (matched) {
          void applyAudioOutputDevice(matched.deviceId, matched.label);
        }
      }
    } catch (err) {
      setAudioOutputStatus({ tone: "err", text: `获取输出设备失败：${err instanceof Error ? err.message : String(err)}` });
    }
  };

  const applyAudioOutputDevice = async (deviceId: string, labelOverride?: string) => {
    const cleanId = deviceId === "default" ? "" : deviceId;
    const stoppedActiveMonitor = selectedAudioOutputIdRef.current !== cleanId && viduPcmMonitorRef.current !== null;
    if (stoppedActiveMonitor) closeViduPcmMonitor();
    selectedAudioOutputIdRef.current = cleanId;
    setSelectedAudioOutputId(cleanId);
    try {
      window.localStorage?.setItem(PREF_AUDIO_OUTPUT_KEY, cleanId);
    } catch {}
    const label =
      labelOverride ||
      audioOutputDevices.find((d) => d.deviceId === deviceId)?.label ||
      (cleanId ? cleanId.slice(0, 12) : "系统默认输出");

    const results: string[] = [];
    const aeRes = await audioRef.current?.setOutputDevice?.(cleanId);
    if (aeRes && !aeRes.ok) {
      setAudioOutputStatus({ tone: "err", text: `切换失败：${aeRes.error || "浏览器不支持 setSinkId"}` });
      pushLog("warn", "audio", `切换输出声卡失败：${aeRes.error || "unsupported"}`);
      return;
    }
    if (viduRtcRef.current) {
      await viduRtcRef.current.setOutputDevice?.(cleanId);
      results.push("微度 RTC");
    }
    if (viduVideoRef.current) {
      const anyV = viduVideoRef.current as HTMLVideoElement & { setSinkId?: (id: string) => Promise<void> };
      if (typeof anyV.setSinkId === "function") {
        await anyV.setSinkId(cleanId).catch(() => {});
      }
    }
    const msg = stoppedActiveMonitor
      ? "已更改声卡，PCM 已静音。重新开始当前会话后使用新声卡。"
      : `Momo 声音已定向输出至：${label}${results.length ? "（含微度原声 + 本地语音）" : ""}`;
    setAudioOutputStatus({ tone: stoppedActiveMonitor ? "err" : "ok", text: msg });
    pushLog("info", "audio", msg);
  };

  const handleTestAudioOutput = async () => {
    try {
      await audioRef.current?.ensurePlayer?.();
      await audioRef.current?.setOutputDevice?.(selectedAudioOutputId);
      await audioRef.current?.playTestBeep?.(750);
      const label =
        audioOutputDevices.find((d) => (d.deviceId === "default" ? "" : d.deviceId) === selectedAudioOutputId)?.label ||
        "系统默认输出";
      setAudioOutputStatus({ tone: "ok", text: `已向「${label}」发送 0.75 秒和弦测试音，请观察直播伴侣音柱是否跳动` });
    } catch (err) {
      setAudioOutputStatus({ tone: "err", text: `测试音播放失败：${String(err)}` });
    }
  };

  useEffect(() => {
    void refreshAudioOutputDevices(false);
    if (selectedAudioOutputId) {
      void audioRef.current?.setOutputDevice?.(selectedAudioOutputId);
      void viduRtcRef.current?.setOutputDevice?.(selectedAudioOutputId);
    }
    const onDeviceChange = () => void refreshAudioOutputDevices(false);
    navigator.mediaDevices?.addEventListener?.("devicechange", onDeviceChange);
    return () => {
      navigator.mediaDevices?.removeEventListener?.("devicechange", onDeviceChange);
    };
  }, []);

  useEffect(() => {
    apiFetch("/api/rtmp/config")
      .then((r) => r.json())
      .then((d) => {
        if (d?.ok) {
          setRtmpEnvInfo({
            hasEnvRtmp: Boolean(d.hasEnvRtmp),
            maskedEnvUrl: String(d.maskedEnvUrl || ""),
            ffmpegAvailable: Boolean(d.ffmpeg?.available),
            preferredEncoder: String(d.ffmpeg?.preferredEncoder || ""),
          });
          if (d.hasEnvRtmp) {
            setRtmpUseEnv(true);
          }
          if (d.relay) {
            setLocalRtmpStatus(d.relay);
          }
        }
      })
      .catch(() => {});
  }, []);

  const handleProbeRtmp = async () => {
    setRtmpProbeState({ busy: true, message: "正在测试推流节点连通性…" });
    try {
      const res = await apiFetch("/api/rtmp/probe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          rtmpUseEnv && rtmpEnvInfo.hasEnvRtmp
            ? { useEnv: true }
            : { server: viduRtmpUrl.trim(), key: viduRtmpKey.trim() }
        ),
      });
      const data = await res.json();
      if (data.ok) {
        const msg = `✓ 节点可达 (${data.protocol}://${data.host}:${data.port} · ${data.rttMs}ms)`;
        setRtmpProbeState({ busy: false, ok: true, message: msg });
        pushLog("info", "web", `RTMP 探测成功：${msg}`);
      } else {
        const msg = data.error || "推流地址不可达";
        setRtmpProbeState({ busy: false, ok: false, message: `✕ ${msg}` });
        pushLog("warn", "web", `RTMP 探测失败：${msg}`);
      }
    } catch (err) {
      setRtmpProbeState({ busy: false, ok: false, message: `✕ 探测请求失败：${String(err)}` });
    }
  };

  const handleToggleLocalRtmp = async () => {
    if (localRtmpRef.current?.isRunning || localRtmpStatus.phase === "live" || localRtmpStatus.phase === "starting") {
      await localRtmpRef.current?.stop();
      await apiFetch("/api/rtmp/stop", { method: "POST" }).catch(() => {});
      pushLog("info", "web", "已停止本机 FFmpeg RTMP 推流");
      return;
    }
    const targetUrl = combineRtmpServerAndKey(viduRtmpUrl, viduRtmpKey);
    if (!(rtmpUseEnv && rtmpEnvInfo.hasEnvRtmp) && !targetUrl) {
      setRtmpProbeState({ busy: false, ok: false, message: "✕ 请先填入 rtmp:// 或 rtmps:// 推流地址" });
      return;
    }
    if (!localRtmpRef.current) {
      localRtmpRef.current = new LocalRtmpPublisher();
    }
    const proto = window.location.protocol === "https:" ? "wss" : "ws";
    const wsUrl = `${proto}://${window.location.host}/ws/rtmp-relay`;
    try {
      await localRtmpRef.current.start({
        wsUrl,
        ...(rtmpUseEnv && rtmpEnvInfo.hasEnvRtmp
          ? { useEnv: true }
          : { server: viduRtmpUrl.trim(), key: viduRtmpKey.trim() }),
        width: 720,
        height: 1280,
        fps: 30,
        videoBitrateKbps: 3500,
        audioBitrateKbps: 128,
        showAiLabel: showDouyinAiBadge,
        getVideoSource: () => {
          const v = viduVideoRef.current;
          if (v && v.videoWidth > 0 && v.readyState >= 2 && viduVideoVisible) {
            return v;
          }
          return canvasRef.current;
        },
        getAudioStream: () => {
          const v = viduVideoRef.current as (HTMLVideoElement & { captureStream?: () => MediaStream }) | null;
          if (v && viduVideoVisible && typeof v.captureStream === "function") {
            try {
              const s = v.captureStream();
              if (s.getAudioTracks().length > 0) return s;
            } catch {}
          }
          return audioRef.current?.getBroadcastAudioStream?.() ?? null;
        },
        onStatus: (st) => {
          setLocalRtmpStatus(st);
        },
      });
      pushLog("info", "web", "📡 已启动本机 FFmpeg 9:16 RTMP 推流（720×1280 · 30fps）");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setLocalRtmpStatus({ phase: "error", uptimeSec: 0, bytesIn: 0, lastError: msg, message: msg });
      pushLog("error", "web", `本机 FFmpeg 推流启动失败：${msg}`);
    }
  };

  const handleCopyBroadcastUrl = () => {
    const url = buildStageUrl({ fit: broadcastFit, hud: false, aiLabel: showDouyinAiBadge, audioSink: "BlackHole" });
    navigator.clipboard?.writeText(url).catch(() => {});
    pushLog("info", "web", `已复制纯净播控路由（支持与 /admin 联动）：${url}`);
  };

  const handleOpenStagePopup = () => {
    const params = new URLSearchParams({
      source: "1",
      fit: broadcastFit,
      hud: broadcastShowHudState ? "1" : "0",
      aiLabel: showDouyinAiBadge ? "1" : "0",
      audioSink: "BlackHole",
    });
    const url = `${window.location.origin}/companion-preview.html?${params.toString()}`;
    const win = openStagePopup(url, "MomoCompanionPreview");
    if (!win) {
      pushLog("warn", "web", "弹窗被浏览器拦截：请允许本站弹出窗口后重试");
    }
  };

  const handleOpenAdminConsole = () => {
    window.open(`${window.location.origin}/admin`, "MomoAdminConsole");
  };

  const handleCopyDouyinSnippet = async () => {
    try {
      const res = await apiFetch("/api/douyin/snippet");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const code = await res.text();
      await navigator.clipboard?.writeText(code);
      pushLog("info", "web", "✓ 已复制抖音弹幕控制台转发器 v2：请贴到自己登录的 live.douyin.com 页面 F12 -> Console");
    } catch (err) {
      pushLog("warn", "web", `复制抖音弹幕脚本失败：${String(err)}`);
    }
  };

  const viduWarmingUp =
    renderMode === "vidu" &&
    (viduStatus.phase === "creating" ||
      viduStatus.phase === "connecting" ||
      (viduStatus.phase === "live" && !viduRtcState.firstFrameRendered));
  const currentVoiceObj = voiceOptions.find((v) => v.id === persona.voiceName);
  const currentAvatarUrl = currentAvatarItem?.url || `/assets/${encodeURIComponent(selectedAvatar)}`;
  const formatLikes = (n: number) => (n >= 10000 ? `${(n / 10000).toFixed(1)}万` : String(n));

  const vuLevel = (mul: number) => `${Math.max(3, Math.min(14, Math.round(micRms * 14 * mul)))}px`;
  const formatElapsed = (sec: number) =>
    `${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")}`;

  const renderStatus = resolveRenderStatus({
    appMode,
    renderMode,
    mossState,
    isBusy,
    isLive,
    viduPhase: viduStatus.phase,
    viduModelLabel: viduStatus.model || viduModel,
    viduPlatformStatus: viduStatus.platformStatus,
    viduElapsedLabel: formatElapsed(viduElapsedSec),
    hasViduKey,
    viduCreditsTotal: viduCredits ? viduCredits.totalRemain : null,
    isLocAvatar,
    hasLocAvatar,
    locAvatarStatus,
    transport,
    hasLiveKit,
    avatarConnected: avatarServer.connected,
    avatarUrl: avatarServer.url,
    avatarGpu: avatarServer.gpu,
    avatarBindState: avatarServer.bindState ?? "idle",
    avatarBindError: avatarServer.bindError,
    avatarDesiredId: avatarServer.desiredAvatarId,
    avatarBoundId: avatarServer.boundAvatarId,
    isMockGpu,
    isAvatarBoundReady,
    speakingVideoVisible,
    lastFallbackLabel: formatFallbackReason(lastFallbackInfo?.reason || telemetry.activeTurnFallbackReason),
    activeTurnMode: telemetry.activeTurnMode,
    voiceName: currentVoiceObj?.name || "暖暖",
  });

  const handleToggleLocalDuck = (next: boolean) => {
    localDuckEnabledRef.current = next;
    setLocalDuckEnabled(next);
    if (!next && localDuckedRef.current) {
      localDuckedRef.current = false;
      audioRef.current?.setDucking?.(false);
    }
  };

  const checklistItems: ChecklistItem[] = [
    {
      key: "engine",
      label: isLocAvatar
        ? "开播引擎 · LocAvatar"
        : renderMode === "vidu"
        ? "开播引擎 · 微度 Vidu"
        : "开播引擎 · 语音彩排",
      ok: isLocAvatar ? hasLocAvatar : renderMode === "vidu" ? hasMossKey && hasViduKey : hasMossKey,
      ...(isLocAvatar
        ? hasLocAvatar
          ? {}
          : { hint: "网关未配置 LocAvatar Bridge" }
        : renderMode === "vidu" && !hasViduKey
        ? { hint: "未配置 VIDU_API_KEY" }
        : !hasMossKey
        ? { hint: "未配置 MOSS 密钥" }
        : {}),
    },
    {
      key: "audio",
      label: "声卡与推流",
      ok: Boolean(selectedAudioOutputId) || audioOutputDevices.length === 0,
      ...(Boolean(selectedAudioOutputId) || audioOutputDevices.length === 0
        ? {}
        : { hint: "尚未选择输出声卡" }),
    },
    {
      key: "aiLabel",
      label: "AI 合规角标",
      ok: showDouyinAiBadge,
      ...(showDouyinAiBadge ? {} : { hint: "建议开启抖音 AI 合成标识" }),
    },
  ];

  return (
    <div
      className={`layout ${cleanMode ? "clean-mode" : ""} ${broadcastMode ? "broadcast-mode" : ""} ${
        presenting ? "presenting" : ""
      } fit-${broadcastFit} mode-${appMode}`}
    >
      {/* LEFT STAGE */}
      <main className="stage-col">
        {!broadcastMode && (
          <StudioTopbar
            appMode={appMode}
            onSwitchAppMode={handleSwitchAppMode}
            statusTone={renderStatus.tone}
            statusShort={renderStatus.shortText}
            statusDetail={renderStatus.detail}
            cleanMode={cleanMode}
            onToggleCleanMode={() => setCleanMode((v) => !v)}
            onEnterPureBroadcast={() => {
              setCleanMode(false);
              setShowDouyinAiBadge(true);
              setPresenting(true);
            }}
            onOpenAdmin={handleOpenAdminConsole}
          />
        )}

        <div
          className={`viewport-wrap ${aiPlaying ? "ai-speaking" : ""} ${
            appMode === "1v1" ? "phone-stage" : "live-stage"
          } ${appMode === "1v1" && (isLive || mossState === "connecting") ? "phone-in-call" : ""} ${
            hasCornerTag(appMode, showDouyinAiBadge, broadcastShowHud, broadcastMode) ? "has-corner-tag" : ""
          }`}
        >
          {/* Layering fix: keep <video> ALWAYS opacity:1 (muted for AliRTC!) at z-index:1 so Chrome hardware
              decoder NEVER throttles; fade the top <canvas> preview cleanly to opacity:0 once clear Vidu frames arrive! */}
          <video
            ref={viduVideoRef}
            className={`vidu-video ${viduVideoVisible ? "vidu-visible" : ""}`}
            muted={!isLocAvatar}
            autoPlay
            playsInline
            onClick={() => {
              if (isLocAvatar) {
                void viduVideoRef.current?.play().catch(() => {});
              } else {
                viduRtcRef.current?.unmuteAndPlay?.();
              }
            }}
          />
          <canvas
            ref={canvasRef}
            width={1024}
            height={1024}
            className={`avatar-canvas ${viduVideoVisible ? "canvas-hidden-for-vidu" : ""}`}
          />

          {appMode === "1v1" && (
            <PhoneStage
              personaName={persona.name}
              phoneSubtitle={renderStatus.phoneSubtitle}
              currentAvatarUrl={currentAvatarUrl}
              isLocAvatar={isLocAvatar}
              isLive={isLive}
              connecting={mossState === "connecting"}
              cleanMode={cleanMode}
              onExitCleanMode={() => setCleanMode(false)}
              dialSubText={
                isLocAvatar
                  ? "LocAvatar 数字人内核启动中（首次生成首窗约 2–4 秒），接通后可直接开口聊天"
                  : "全双工实时音视频链路接通中，接通后可直接开口聊天"
              }
              onHangup={handleHangup}
              voiceLabel={currentVoiceObj?.label || "暖暖 · 温柔甜美女声"}
              callDisabled={!gwConnected || isBusy || (isLocAvatar ? !hasLocAvatar : !hasMossKey)}
              callCtaLabel={
                isLocAvatar
                  ? "拨通数字人电话"
                  : renderMode === "avatar"
                  ? isRealGpu && isAvatarBoundReady
                    ? "拨通视频电话"
                    : "拨通 1V1 通话"
                  : "拨通语音电话"
              }
              onConnect={() => void handleConnect()}
              micMuted={micMuted}
              onToggleMic={handleToggleMic}
              screenActive={screenActive}
              cameraActive={cameraActive}
              onToggleVideo={handleToggleVideo}
            />
          )}

          <StageOverlays
            appMode={appMode}
            isLocAvatar={isLocAvatar}
            showDouyinAiBadge={showDouyinAiBadge}
            broadcastMode={broadcastMode}
            broadcastShowHud={broadcastShowHud}
            viduWarmingUp={viduWarmingUp}
            viduPhase={viduStatus.phase}
            viduWarmupSec={viduWarmupSec}
            waitingTimeout={viduRtcState.waitingTimeout}
            lastError={viduRtcState.lastError}
            showViduVideo={showViduVideo}
            firstFrameRendered={viduRtcState.firstFrameRendered}
            needsAudioClick={viduRtcState.needsAudioClick}
            viduVideoVisible={viduVideoVisible}
            onResubscribe={() => viduRtcRef.current?.resubscribe?.()}
            onHangup={handleHangup}
            onUnmuteClick={() => viduRtcRef.current?.unmuteAndPlay?.()}
            screenActive={screenActive}
            cameraActive={cameraActive}
            cleanMode={cleanMode}
            pipVideoRef={pipVideoRef}
            activeVideoSceneVer={activeVideoSceneVer}
            activeVideoFrameHash={activeVideoFrameHash}
            onRefreshVisionFrame={handleRefreshVisionFrame}
            userSubtitle={userSubtitle}
            aiSubtitle={aiSubtitle}
          />

          {broadcastMode && (
            <BroadcastHoverDock
              fit={broadcastFit}
              onToggleFit={() => setBroadcastFit((f) => (f === "9x16" ? "fill" : "9x16"))}
              onOpenAdmin={handleOpenAdminConsole}
              onExit={() => {
                setPresenting(false);
                setCleanMode(false);
              }}
            />
          )}

          {appMode === "live" && broadcastShowHud && (
            <LiveStage
              personaName={persona.name}
              anchorAvatarUrl={
                viduCloudAvatars.find((a) => a.id === selectedViduAvatarId)?.previewUrl ||
                viduCloudAvatars.find((a) => a.id === selectedViduAvatarId)?.imageUri ||
                currentAvatarUrl
              }
              liveLikeCount={liveLikeCount}
              liveFollowed={liveFollowed}
              onToggleFollow={() => {
                setLiveFollowed((v) => !v);
                if (!liveFollowed) spawnFloatingHearts(5);
              }}
              liveViewerCount={liveViewerCount}
              activeAction={viduActions.active}
              isViduLive={isViduLive}
              floatingHearts={floatingHearts}
              liveStageInput={liveStageInput}
              onLiveStageInputChange={setLiveStageInput}
              onStageSendDanmaku={handleStageSendDanmaku}
              isLive={isLive}
              micMuted={micMuted}
              onToggleMic={handleToggleMic}
              onNeedLiveHint={() =>
                pushLog("info", "web", "请先在右侧选择开播引擎并点击「开始直播」或「开始语音彩排」，即可开启实时连麦")
              }
              vuLevel={vuLevel}
              onQuickGift={handleStageQuickGift}
              onQuickLike={handleStageQuickLike}
              formatLikes={formatLikes}
            />
          )}

          <StageFeed
            show={broadcastShowHud && showStageDanmaku}
            stageGiftToast={stageGiftToast}
            stageEnterRibbon={stageEnterRibbon}
            danmakuList={danmakuList}
          />
        </div>

        {/* Hide redundant bottom dock when in full-screen 1V1 active phone call (uses native FaceTime floating bar!) */}
        {!(appMode === "1v1" && (isLive || mossState === "connecting")) && (
          <StageDock
            appMode={appMode}
            isLive={isLive}
            isBusy={isBusy}
            renderMode={renderMode}
            isLocAvatar={isLocAvatar}
            viduPhase={viduStatus.phase}
            gwConnected={gwConnected}
            hasMossKey={hasMossKey}
            hasViduKey={hasViduKey}
            hasLocAvatar={hasLocAvatar}
            micMuted={micMuted}
            screenActive={screenActive}
            cameraActive={cameraActive}
            onConnect={handleConnect}
            onHangup={handleHangup}
            onToggleMic={handleToggleMic}
            onToggleVideo={handleToggleVideo}
            onPipelineSelfTest={handlePipelineSelfTest}
            vuLevel={vuLevel}
          />
        )}
      </main>

      {/* RIGHT WORKBENCH PANEL */}
      <aside className="panel-col" inert={cleanMode}>
        <div className={`panel-tabs ${appMode === "live" ? "panel-tabs-3" : ""}`} role="tablist" aria-label="工作台面板">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "runtime"}
            className={`tab-btn ${activeTab === "runtime" ? "active" : ""}`}
            onClick={() => setActiveTab("runtime")}
          >
            {appMode === "1v1" ? "通话" : "开播"}
          </button>
          {appMode === "live" && (
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "live"}
              className={`tab-btn ${activeTab === "live" ? "active" : ""}`}
              onClick={() => setActiveTab("live")}
            >
              互动{danmakuList.length > 0 ? ` (${danmakuList.length})` : ""}
            </button>
          )}
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "persona"}
            className={`tab-btn ${activeTab === "persona" ? "active" : ""}`}
            onClick={() => setActiveTab("persona")}
          >
            人设与记录
          </button>
        </div>

        <div className="panel-scroll">
          {viduStatus.phase === "unconfirmed" && (
            <div className="gpu-banner down">
              <strong>微度停表待确认（平台返回：{viduStatus.platformStatus || "查询失败"}）</strong>
              <span>
                会话 {viduStatus.liveId || viduStatus.lastLiveId || ""} 尚未收到平台终态（ended），请立即重查或前往微度控制台核实。
              </span>
              <div className="row">
                <button type="button" className="mini-btn accent" onClick={handleRecheckViduStop}>
                  重查停表状态
                </button>
                <button type="button" className="mini-btn danger-outline" onClick={handleRetryViduStop}>
                  重试发送挂断
                </button>
              </div>
            </div>
          )}

          {usage && (
            <div className="usage-banner">
              上次结算（MOSS 计费口径，以平台账单为准）：纯语音段 {(usage.audio_duration_ms / 1000).toFixed(1)}s ·
              音视频段 {(usage.video_duration_ms / 1000).toFixed(1)}s · 搜索 {usage.web_search_count} 次
            </div>
          )}

          {activeTab === "runtime" ? (
            appMode === "1v1" ? (
              <>
                <SessionCard
                  gwConnected={gwConnected}
                  statusDetail={renderStatus.detail}
                  isLocAvatar={isLocAvatar}
                  hasLocAvatar={hasLocAvatar}
                  locAvatarStatus={locAvatarStatus}
                  transport={transport}
                  hasLiveKit={hasLiveKit}
                  renderMode={renderMode}
                  isLive={isLive}
                  handleRenderMode={handleRenderMode}
                  avatarServer={avatarServer}
                  selectedAvatar={selectedAvatar}
                  lastFallbackInfo={lastFallbackInfo}
                  isMockGpu={isMockGpu}
                  avatarUrlInput={avatarUrlInput}
                  setAvatarUrlInput={setAvatarUrlInput}
                  connectAvatarUrl={connectAvatarUrl}
                  handleRetryAvatarBind={handleRetryAvatarBind}
                  formatFallbackReason={formatFallbackReason}
                  scenes={PERSONA_PRESETS}
                  activeSceneKey={activeSceneKey}
                  applyScenePreset={applyScenePreset}
                />
                <AvatarCard
                  idleMode={idleMode}
                  handleIdleMode={handleIdleMode}
                  hasPasteBox={hasPasteBox}
                  currentAvatarItem={currentAvatarItem}
                  avatars={avatars}
                  selectedAvatar={selectedAvatar}
                  handleSelectAvatar={handleSelectAvatar}
                  handleUploadAvatar={handleUploadAvatar}
                />
                <MossParamsCard
                  persona={persona}
                  setPersona={setPersona}
                  isLive={isLive}
                  isLocAvatar={isLocAvatar}
                  hasMossKey={hasMossKey}
                  handleApplyMoss11Live={handleApplyMoss11Live}
                  voiceOptions={voiceOptions}
                  handleVoiceChange={handleVoiceChange}
                  currentVoiceObj={currentVoiceObj}
                  voiceDesignOpen={voiceDesignOpen}
                  setVoiceDesignOpen={setVoiceDesignOpen}
                  voiceDesignName={voiceDesignName}
                  setVoiceDesignName={setVoiceDesignName}
                  voiceDesignPrompt={voiceDesignPrompt}
                  setVoiceDesignPrompt={setVoiceDesignPrompt}
                  voiceDesignBusy={voiceDesignBusy}
                  voiceDesignMsg={voiceDesignMsg}
                  voiceDesignPreviewUrl={voiceDesignPreviewUrl}
                  handleDesignCustomVoice={handleDesignCustomVoice}
                  voiceDesignTemplates={VOICE_DESIGN_TEMPLATES}
                  standbySelectValue={standbySelectValue}
                  handleStandbyPresetChange={handleStandbyPresetChange}
                  localDuckEnabled={localDuckEnabled}
                  onToggleLocalDuck={handleToggleLocalDuck}
                />
                <DiagnosticsCard
                  telemetry={telemetry}
                  activeMediaOutput={activeMediaOutput}
                  persona={persona}
                  renderMode={renderMode}
                  effectiveMode={effectiveMode}
                  avatarServer={avatarServer}
                  activeVideoSceneVer={activeVideoSceneVer}
                  mossSessionId={mossSessionId}
                  handleExportDiagnostics={handleExportDiagnostics}
                />
              </>
            ) : (
              <>
                <ChecklistCard items={checklistItems} />
                <EngineCard
                  gwConnected={gwConnected}
                  isLocAvatar={isLocAvatar}
                  hasLocAvatar={hasLocAvatar}
                  locAvatarStatus={locAvatarStatus}
                  renderMode={renderMode}
                  isLive={isLive}
                  isViduLive={isViduLive}
                  hasViduKey={hasViduKey}
                  handleRenderMode={handleRenderMode}
                  viduModel={viduModel}
                  setViduModel={setViduModel}
                  viduResolution={viduResolution}
                  setViduResolution={setViduResolution}
                  viduCredits={viduCredits}
                  refreshViduCredits={refreshViduCredits}
                  viduCloudStatus={viduCloudStatus}
                  viduCloudAvatars={viduCloudAvatars}
                  selectedViduAvatarId={selectedViduAvatarId}
                  handleSelectViduCloudAvatar={handleSelectViduCloudAvatar}
                  currentAvatarUrl={currentAvatarUrl}
                  selectedAvatar={selectedAvatar}
                />
                <AudioOutputCard
                  audioOutputDevices={audioOutputDevices}
                  selectedAudioOutputId={selectedAudioOutputId}
                  refreshAudioOutputDevices={refreshAudioOutputDevices}
                  applyAudioOutputDevice={applyAudioOutputDevice}
                  handleTestAudioOutput={handleTestAudioOutput}
                  audioOutputStatus={audioOutputStatus}
                  isSourceWindow={isSourceWindow}
                  viduPcmMonitorEnabled={viduPcmMonitorEnabled}
                  setViduPcmMonitorEnabled={setViduPcmMonitorEnabled}
                  viduPcmDelayMs={viduPcmDelayMs}
                  setViduPcmDelayMs={setViduPcmDelayMs}
                  isViduLive={isViduLive}
                  mossState={mossState}
                />
                <RtmpCard
                  rtmpPushEngine={rtmpPushEngine}
                  setRtmpPushEngine={setRtmpPushEngine}
                  isViduLive={isViduLive}
                  renderMode={renderMode}
                  rtmpEnvInfo={rtmpEnvInfo}
                  rtmpUseEnv={rtmpUseEnv}
                  setRtmpUseEnv={setRtmpUseEnv}
                  viduRtmpUrl={viduRtmpUrl}
                  setViduRtmpUrl={setViduRtmpUrl}
                  viduRtmpKey={viduRtmpKey}
                  setViduRtmpKey={setViduRtmpKey}
                  showDouyinAiBadge={showDouyinAiBadge}
                  setShowDouyinAiBadge={setShowDouyinAiBadge}
                  localRtmpStatus={localRtmpStatus}
                  rtmpProbeState={rtmpProbeState}
                  handleProbeRtmp={handleProbeRtmp}
                  handleToggleLocalRtmp={handleToggleLocalRtmp}
                  handleCopyDouyinSnippet={handleCopyDouyinSnippet}
                  handleOpenStagePopup={handleOpenStagePopup}
                  handleCopyBroadcastUrl={handleCopyBroadcastUrl}
                />
                <MossParamsCard
                  persona={persona}
                  setPersona={setPersona}
                  isLive={isLive}
                  isLocAvatar={isLocAvatar}
                  hasMossKey={hasMossKey}
                  handleApplyMoss11Live={handleApplyMoss11Live}
                  voiceOptions={voiceOptions}
                  handleVoiceChange={handleVoiceChange}
                  currentVoiceObj={currentVoiceObj}
                  voiceDesignOpen={voiceDesignOpen}
                  setVoiceDesignOpen={setVoiceDesignOpen}
                  voiceDesignName={voiceDesignName}
                  setVoiceDesignName={setVoiceDesignName}
                  voiceDesignPrompt={voiceDesignPrompt}
                  setVoiceDesignPrompt={setVoiceDesignPrompt}
                  voiceDesignBusy={voiceDesignBusy}
                  voiceDesignMsg={voiceDesignMsg}
                  voiceDesignPreviewUrl={voiceDesignPreviewUrl}
                  handleDesignCustomVoice={handleDesignCustomVoice}
                  voiceDesignTemplates={VOICE_DESIGN_TEMPLATES}
                  standbySelectValue={standbySelectValue}
                  handleStandbyPresetChange={handleStandbyPresetChange}
                  localDuckEnabled={localDuckEnabled}
                  onToggleLocalDuck={handleToggleLocalDuck}
                />
                <DiagnosticsCard
                  telemetry={telemetry}
                  activeMediaOutput={activeMediaOutput}
                  persona={persona}
                  renderMode={renderMode}
                  effectiveMode={effectiveMode}
                  avatarServer={avatarServer}
                  activeVideoSceneVer={activeVideoSceneVer}
                  mossSessionId={mossSessionId}
                  handleExportDiagnostics={handleExportDiagnostics}
                />
              </>
            )
          ) : activeTab === "live" ? (
            <LiveInteractPanel
              liveAtmosphereOn={liveAtmosphereOn}
              setLiveAtmosphereOn={setLiveAtmosphereOn}
              handleRunLiveDemoSequence={handleRunLiveDemoSequence}
              liveStats={liveStats}
              idleChatterSec={idleChatterSec}
              handleIdleChatterChange={handleIdleChatterChange}
              viduStatus={viduStatus}
              viduModel={viduModel}
              viduElapsedSec={viduElapsedSec}
              formatElapsed={formatElapsed}
              viduRtcState={viduRtcState}
              renderMode={renderMode}
              viduCredits={viduCredits}
              hasViduKey={hasViduKey}
              isViduLive={isViduLive}
              isLive={isLive}
              handleRenderMode={handleRenderMode}
              viduCloudStatus={viduCloudStatus}
              viduCloudAvatars={viduCloudAvatars}
              refreshViduCredits={refreshViduCredits}
              selectedViduAvatarId={selectedViduAvatarId}
              handleSelectViduCloudAvatar={handleSelectViduCloudAvatar}
              currentAvatarUrl={currentAvatarUrl}
              viduActions={viduActions}
              viduQuickActions={VIDU_QUICK_ACTIONS}
              handleViduAction={handleViduAction}
              handleViduCancelQueuedActions={handleViduCancelQueuedActions}
              handleViduInterrupt={handleViduInterrupt}
              viduActionInput={viduActionInput}
              setViduActionInput={setViduActionInput}
              scenes={PERSONA_PRESETS}
              activeSceneKey={activeSceneKey}
              applyScenePreset={applyScenePreset}
              quickBroadcastPresets={QUICK_BROADCAST_PRESETS}
              handleHostBroadcast={handleHostBroadcast}
              hostBroadcastMode={hostBroadcastMode}
              setHostBroadcastMode={setHostBroadcastMode}
              hostBroadcastText={hostBroadcastText}
              setHostBroadcastText={setHostBroadcastText}
              hostBroadcastInterrupt={hostBroadcastInterrupt}
              setHostBroadcastInterrupt={setHostBroadcastInterrupt}
              handleCancelResponse={handleCancelResponse}
              autoReplyDanmaku={autoReplyDanmaku}
              handleToggleAutoDanmaku={handleToggleAutoDanmaku}
              showStageDanmaku={showStageDanmaku}
              setShowStageDanmaku={setShowStageDanmaku}
              danmakuList={danmakuList}
              handleSendDanmaku={handleSendDanmaku}
              sampleDanmaku={SAMPLE_DANMAKU}
              dmUserInput={dmUserInput}
              setDmUserInput={setDmUserInput}
              dmTypeInput={dmTypeInput}
              setDmTypeInput={setDmTypeInput}
              dmTextInput={dmTextInput}
              setDmTextInput={setDmTextInput}
              dmInterrupt={dmInterrupt}
              setDmInterrupt={setDmInterrupt}
              liveWebhookUrl={liveWebhookUrl}
              copiedWebhook={copiedWebhook}
              handleCopyWebhookCurl={handleCopyWebhookCurl}
            />
          ) : (
            <PersonaPanel
              persona={persona}
              setPersona={setPersona}
              isLive={isLive}
              sendControl={sendControl}
              scenes={PERSONA_PRESETS}
              activeSceneKey={activeSceneKey}
              applyScenePreset={applyScenePreset}
              chatHistory={chatHistory}
              setChatHistory={setChatHistory}
              logs={logs}
              setLogs={setLogs}
            />
          )}
        </div>
      </aside>
    </div>
  );
}
