export type RenderStatusTone = "live" | "warn" | "danger" | "neutral" | "muted";

export interface RenderStatusView {
  tone: RenderStatusTone;
  /** ≤ 14 characters, single status pill in the top bar */
  shortText: string;
  /** Full explanation for title / panel */
  detail: string;
  /** 1V1 phone HUD second line, derived from the same branch (never contradicts shortText) */
  phoneSubtitle: string;
}

export interface RenderStatusInput {
  appMode: "1v1" | "live";
  renderMode: "avatar" | "voice" | "vidu";
  mossState: "idle" | "connecting" | "ready" | "closing" | "error";
  isBusy: boolean;
  isLive: boolean;
  viduPhase: "idle" | "creating" | "connecting" | "live" | "stopping" | "unconfirmed" | "error";
  viduModelLabel: string;
  viduPlatformStatus?: string;
  viduElapsedLabel: string;
  hasViduKey: boolean;
  viduCreditsTotal: number | null;
  isLocAvatar: boolean;
  hasLocAvatar: boolean;
  locAvatarStatus: {
    sessionActive?: boolean;
    connected?: boolean;
    engine?: string;
    lastError?: string;
    queueDepth?: number;
  } | null;
  transport: "ws" | "livekit";
  hasLiveKit: boolean;
  avatarConnected: boolean;
  avatarUrl: string;
  avatarGpu: string;
  avatarBindState: string;
  avatarBindError?: string;
  avatarDesiredId?: string;
  avatarBoundId?: string;
  isMockGpu: boolean;
  isAvatarBoundReady: boolean;
  speakingVideoVisible: boolean;
  lastFallbackLabel: string;
  activeTurnMode: string;
  voiceName: string;
}

export function resolveRenderStatus(i: RenderStatusInput): RenderStatusView {
  const voiceName = i.voiceName || "暖暖";
  const elapsed = i.viduElapsedLabel;
  const callingText = "正在呼叫对方…";

  if (i.isLocAvatar) {
    const engine = (i.locAvatarStatus?.engine || "vidu").toUpperCase();
    const via = i.transport === "livekit" && i.hasLiveKit ? "LiveKit SFU" : "WS fMP4";
    const liveLine = `${elapsed} · ${via === "LiveKit SFU" ? "LiveKit 实时视频" : "高清实时视频"}`;
    if (i.locAvatarStatus?.lastError || i.mossState === "error") {
      const err = i.locAvatarStatus?.lastError || "连接异常";
      return {
        tone: "danger",
        shortText: "LocAvatar 异常",
        detail: `LocAvatar（${engine}）异常：${err} · 传输 ${via}`,
        phoneSubtitle: i.isLive ? liveLine : i.mossState === "connecting" ? callingText : `${voiceName} · 数字人异常`,
      };
    }
    if (i.mossState === "connecting" || i.isBusy) {
      return {
        tone: "warn",
        shortText: "LocAvatar 接通中",
        detail: `正在启动 LocAvatar 数字人内核（${engine} · ${via}）`,
        phoneSubtitle: callingText,
      };
    }
    if (i.locAvatarStatus?.sessionActive || i.locAvatarStatus?.connected) {
      return {
        tone: "live",
        shortText: "LocAvatar 就绪",
        detail: `${engine} · 传输 ${via}${i.locAvatarStatus.queueDepth ? ` · 队列 ${i.locAvatarStatus.queueDepth}` : ""} · AI 合成内容`,
        phoneSubtitle: i.isLive ? liveLine : `${voiceName} · 数字人就绪`,
      };
    }
    return {
      tone: i.hasLocAvatar ? "neutral" : "warn",
      shortText: "LocAvatar 待机",
      detail: i.hasLocAvatar
        ? `LocAvatar 数字人内核待机（${engine} · 传输 ${via}）`
        : "网关未配置 LocAvatar Bridge",
      phoneSubtitle: i.isLive ? liveLine : callingText,
    };
  }

  if (i.appMode === "1v1") {
    if (i.renderMode === "voice") {
      return {
        tone: "neutral",
        shortText: "1V1 纯语音",
        detail: "MOSS-Live 1.1 纯语音直连（静态形象，无实时口型）",
        phoneSubtitle: i.isLive
          ? `${elapsed} · 纯语音通话`
          : i.mossState === "connecting"
          ? callingText
          : `${voiceName} · 1V1 纯语音`,
      };
    }
    if (!i.avatarConnected) {
      return {
        tone: "danger",
        shortText: "GPU 离线",
        detail: `私有 GPU 渲染服务离线（${i.avatarUrl}）`,
        phoneSubtitle: i.isLive
          ? `${elapsed} · 纯语音降级`
          : i.mossState === "connecting"
          ? callingText
          : `${voiceName} · GPU 离线`,
      };
    }
    if (i.avatarBindState === "error") {
      return {
        tone: "danger",
        shortText: "角色绑定失败",
        detail: i.avatarBindError || "GPU 服务端绑定当前人像失败",
        phoneSubtitle: i.isLive ? `${elapsed} · 纯语音降级` : `${voiceName} · 角色绑定失败`,
      };
    }
    if (i.avatarBindState === "binding") {
      return {
        tone: "warn",
        shortText: "角色绑定中",
        detail: `正在绑定 ${i.avatarDesiredId || i.avatarBoundId || "当前角色"}`,
        phoneSubtitle: i.isLive ? `${elapsed} · 纯语音起答` : `${voiceName} · 角色准备中`,
      };
    }
    if (i.isLive && i.activeTurnMode === "voice-fallback") {
      return {
        tone: "warn",
        shortText: "已降级纯语音",
        detail: `本轮已降级为纯语音（${i.lastFallbackLabel}）`,
        phoneSubtitle: `${elapsed} · 纯语音降级`,
      };
    }
    if (i.isLive && i.speakingVideoVisible) {
      return {
        tone: "live",
        shortText: "视频口型播放中",
        detail: `私有 GPU ${i.avatarGpu} 正在输出实时口型`,
        phoneSubtitle: `${elapsed} · 高清实时视频`,
      };
    }
    if (i.isMockGpu) {
      return {
        tone: "warn",
        shortText: "本地 Mock 渲染",
        detail: "本地 Mock 占位渲染（非真实 4090/5090，仅用于协议联调）",
        phoneSubtitle: i.isLive ? `${elapsed} · 模拟渲染中` : `${voiceName} · 模拟渲染（Mock）`,
      };
    }
    if (i.isAvatarBoundReady) {
      return {
        tone: "live",
        shortText: "GPU 就绪",
        detail: `私有 GPU ${i.avatarGpu} 已就绪 · 角色 ${i.avatarBoundId || i.avatarDesiredId || "已绑定"}`,
        phoneSubtitle: i.isLive ? `${elapsed} · 高清实时视频` : `${voiceName} · 高清视频就绪`,
      };
    }
    return {
      tone: "warn",
      shortText: "待绑定角色",
      detail: "GPU 已连接，等待角色绑定完成",
      phoneSubtitle: i.isLive ? `${elapsed} · 纯语音起答` : `${voiceName} · 角色准备中`,
    };
  }

  // Live room (MOSS-Live 1.1 / Vidu)
  if (i.viduPhase === "unconfirmed") {
    return {
      tone: "danger",
      shortText: "微度停表待确认",
      detail: `微度停表尚未获平台终态确认（platformStatus=${i.viduPlatformStatus || "查询失败"}）`,
      phoneSubtitle: `${elapsed} · 微度直播中`,
    };
  }
  if (i.viduPhase === "live") {
    return {
      tone: "live",
      shortText: "微度直播中",
      detail: `微度 ${i.viduModelLabel} 播流中 · ${elapsed}（下播自动核验平台终态）`,
      phoneSubtitle: `${elapsed} · 微度直播中`,
    };
  }
  if (i.viduPhase === "creating" || i.viduPhase === "connecting") {
    return {
      tone: "warn",
      shortText: "微度接通中",
      detail: `微度 ${i.viduModelLabel} 会话建立中（按秒计费，下播自动停表）`,
      phoneSubtitle: `${elapsed} · 微度接通中`,
    };
  }
  if (i.renderMode === "vidu") {
    return {
      tone: i.hasViduKey ? "neutral" : "danger",
      shortText: i.hasViduKey ? "微度待开播" : "未配置微度密钥",
      detail: i.hasViduKey
        ? `微度 ${i.viduModelLabel} 待开播${i.viduCreditsTotal !== null ? ` · 账户总余 ${i.viduCreditsTotal} 积分` : ""}（按秒计费）`
        : "未在 .env 中检测到 VIDU_API_KEY",
      phoneSubtitle: "",
    };
  }
  return {
    tone: "neutral",
    shortText: i.mossState === "connecting" ? "彩排接通中" : "语音彩排",
    detail: "直播纯语音彩排（不创建微度会话，不计费）",
    phoneSubtitle: "",
  };
}

export function computeDocumentTitle(args: {
  presenting: boolean;
  appMode: "1v1" | "live";
}): string {
  if (args.presenting) return "Momo 纯净源";
  return args.appMode === "live" ? "Momo Studio · 直播间" : "Momo Studio · 个人 1v1";
}
