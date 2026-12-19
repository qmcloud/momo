import type { ViduRtcCredentials } from "@momo/protocol";

const ALIRTC_SDK_URL = "https://g.alicdn.com/apsara-media-box/imp-web-rtc/7.1.9/aliyun-rtc-sdk.js";
const TRTC_SDK_URL = "https://web.sdk.qcloud.com/trtc/webrtc/v5/dist/trtc.js";

function loadScriptOnce(src: string, timeoutMs = 20000): Promise<void> {
  return new Promise((resolve, reject) => {
    if (typeof document === "undefined") {
      reject(new Error("DOM unavailable"));
      return;
    }
    const existing = document.querySelector(`script[src="${src}"]`) as HTMLScriptElement | null;
    if (existing) {
      if (existing.dataset.loaded === "1") {
        resolve();
        return;
      }
      if (existing.dataset.loading === "1") {
        const timer = window.setTimeout(() => {
          existing.remove();
          reject(new Error(`SDK 加载超时: ${src}`));
        }, timeoutMs);
        existing.addEventListener(
          "load",
          () => {
            window.clearTimeout(timer);
            resolve();
          },
          { once: true }
        );
        existing.addEventListener(
          "error",
          () => {
            window.clearTimeout(timer);
            existing.remove();
            reject(new Error(`SDK 加载失败: ${src}`));
          },
          { once: true }
        );
        return;
      }
      // Clean up any stale failed/orphaned script element so retry always inserts a fresh tag!
      existing.remove();
    }
    const s = document.createElement("script");
    s.src = src;
    s.async = true;
    s.dataset.loading = "1";
    const timer = window.setTimeout(() => {
      delete s.dataset.loading;
      s.remove();
      reject(new Error(`SDK 加载超时: ${src}`));
    }, timeoutMs);
    s.onload = () => {
      window.clearTimeout(timer);
      delete s.dataset.loading;
      s.dataset.loaded = "1";
      resolve();
    };
    s.onerror = () => {
      window.clearTimeout(timer);
      delete s.dataset.loading;
      s.remove();
      reject(new Error(`SDK 加载失败: ${src}`));
    };
    document.head.appendChild(s);
  });
}

export interface ViduRtcStreamState {
  joined: boolean;
  remoteOnline: boolean;
  remoteVideoSubscribed: boolean;
  firstFrameRendered: boolean;
  waitingTimeout: boolean;
  needsAudioClick: boolean;
  audioPlaybackState: "idle" | "playing_unmuted" | "blocked_muted";
  videoWidth: number;
  videoHeight: number;
  presentedFrames: number;
  decodedFrames: number;
  videoBytesReceived: number;
  placeholderFramesSkipped: number;
  blackFramesSkipped: number;
  partialJoinRecovered?: boolean;
  lastError?: string;
  joinedTs?: number;
  remoteOnlineTs?: number;
  firstDecodeCallbackTs?: number;
  firstRealDimTs?: number;
  firstFrameTs?: number;
}

export interface ViduRtcCallbacks {
  onLog: (level: "info" | "warn" | "error", msg: string) => void;
  onStreamState: (state: ViduRtcStreamState) => void;
  watchdogMs?: number;
}

const MIN_REAL_VIDEO_DIM = 128; // Reject WebRTC 2x2 / tiny placeholder tracks before real 720p/1024p stream!
const DARK_SCENE_SAFETY_MS = 6500; // Safety valve if a legitimate stream is genuinely very dark
const DEFAULT_WATCHDOG_MS = 35000; // Real Vidu S2 cold-start takes ~15-26s; avoid premature 10s overlay!

function readElementFrameCounts(v: HTMLVideoElement | null): { presented: number; decoded: number } {
  if (!v) return { presented: 0, decoded: 0 };
  try {
    if (typeof v.getVideoPlaybackQuality === "function") {
      const q = v.getVideoPlaybackQuality();
      if (q && typeof q.totalVideoFrames === "number") {
        return { presented: q.totalVideoFrames, decoded: q.totalVideoFrames };
      }
    }
  } catch {}
  const anyV = v as HTMLVideoElement & { webkitDecodedFrameCount?: number };
  if (typeof anyV.webkitDecodedFrameCount === "number") {
    return { presented: anyV.webkitDecodedFrameCount, decoded: anyV.webkitDecodedFrameCount };
  }
  return { presented: 0, decoded: 0 };
}

/**
 * Browser-side subscriber-only WebRTC player for Vidu managed_rtc (AliRTC default / TRTC).
 * Audio & motion instructions flow server-side over Vidu WS; browser strictly subscribes without local publish.
 */
export class ViduRtcPlayer {
  private engine: any = null;
  private kind: "artc" | "trtc" | "" = "";
  private allowRemoteAudio = true;
  private videoEl: HTMLVideoElement | null = null;
  private cb: ViduRtcCallbacks;
  private sessionSeq = 0;
  private channelActive = false;
  private joined = false;
  private remoteOnline = false;
  private remoteVideoSubscribed = false;
  private firstFrameRendered = false;
  private waitingTimeout = false;
  private needsAudioClick = false;
  private audioPlaybackState: "idle" | "playing_unmuted" | "blocked_muted" = "idle";
  private partialJoinRecovered = false;
  private lastError: string | undefined;
  private videoWidth = 0;
  private videoHeight = 0;
  private presentedFrames = 0;
  private decodedFrames = 0;
  private videoBytesReceived = 0;
  private placeholderFramesSkipped = 0;
  private blackFramesSkipped = 0;
  private rvfcFrameCount = 0;
  private subscribeEpoch = 0;
  private baselinePresentedFrames = 0;
  private baselineRvfcFrames = 0;
  private joinedTs: number | undefined;
  private remoteOnlineTs: number | undefined;
  private firstDecodeCallbackTs: number | undefined;
  private firstRealDimTs: number | undefined;
  private firstFrameTs: number | undefined;
  private lastRemoteUid = "";
  private firstFrameTimer: number | null = null;
  private framePollTimer: number | null = null;
  private pendingBindTimers: number[] = [];
  private detachVideoListeners: (() => void) | null = null;
  private detachGestureUnmute: (() => void) | null = null;
  private lumaCanvas: HTMLCanvasElement | null = null;
  private lumaCtx: CanvasRenderingContext2D | null = null;
  private primeAudioCtx: AudioContext | null = null;
  private lastFrameAdvanceTs = 0;
  private autoResubscribeAttempts = 0;
  private static readonly FREEZE_FALLBACK_MS = 6500;
  private static readonly MAX_AUTO_RESUBSCRIBE = 3;
  private outputDeviceId = "";
  private audioSinkObserver: MutationObserver | null = null;
  private artcAudioRoutes = new Map<string, { element: HTMLAudioElement; deviceId: string; track: MediaStreamTrack }>();
  private pendingArtcAudio = new Map<string, { element: HTMLAudioElement; deviceId: string }>();

  constructor(cb: ViduRtcCallbacks) {
    this.cb = cb;
  }

  /**
   * Call synchronously inside the user's "Go Live" button click handler!
   * Unlocks page-level AudioContext activation WITHOUT touching videoEl.srcObject!
   * (Touching videoEl.srcObject with a fake MediaStream broke AliRTC 7.1.9's setRemoteViewConfig/Is()!)
   */
  primeFromUserGesture(_videoEl?: HTMLVideoElement | null): void {
    try {
      const win = typeof window !== "undefined" ? (window as unknown as Record<string, any>) : null;
      const AC = win?.AudioContext || win?.webkitAudioContext;
      if (AC) {
        if (!this.primeAudioCtx || this.primeAudioCtx.state === "closed") {
          this.primeAudioCtx = new AC();
        }
        const ctx = this.primeAudioCtx;
        if (ctx && ctx.state === "suspended") {
          void ctx.resume().catch(() => {});
        }
        if (ctx) {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          gain.gain.value = 0.00001;
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start();
          osc.stop(ctx.currentTime + 0.05);
        }
      }
    } catch {
      // Safe no-op in headless/Node environments
    }
  }

  private isFrameNonBlack(v: HTMLVideoElement): boolean {
    if (typeof document === "undefined") return true;
    try {
      if (!this.lumaCanvas) {
        const c = document.createElement("canvas");
        c.width = 16;
        c.height = 16;
        const ctx = typeof c.getContext === "function" ? c.getContext("2d", { willReadFrequently: true }) : null;
        if (!ctx || typeof ctx.drawImage !== "function" || typeof ctx.getImageData !== "function") {
          return true;
        }
        this.lumaCanvas = c;
        this.lumaCtx = ctx;
      }
      const ctx = this.lumaCtx;
      if (!ctx) return true;
      ctx.drawImage(v, 0, 0, 16, 16);
      const data = ctx.getImageData(0, 0, 16, 16).data;
      let sumLuma = 0;
      let maxCh = 0;
      const pixels = data.length / 4;
      for (let i = 0; i < data.length; i += 4) {
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        if (r > maxCh) maxCh = r;
        if (g > maxCh) maxCh = g;
        if (b > maxCh) maxCh = b;
        sumLuma += 0.299 * r + 0.587 * g + 0.114 * b;
      }
      const meanLuma = pixels > 0 ? sumLuma / pixels : 0;
      return meanLuma >= 6 || maxCh >= 18;
    } catch {
      // Cross-origin or mock environment -> don't block valid real-dimension video
      return true;
    }
  }

  private emitState(): void {
    this.cb.onStreamState({
      joined: this.joined,
      remoteOnline: this.remoteOnline,
      remoteVideoSubscribed: this.remoteVideoSubscribed,
      firstFrameRendered: this.firstFrameRendered,
      waitingTimeout: this.waitingTimeout,
      needsAudioClick: this.needsAudioClick,
      audioPlaybackState: this.audioPlaybackState,
      videoWidth: this.videoWidth,
      videoHeight: this.videoHeight,
      presentedFrames: Math.max(this.presentedFrames, this.rvfcFrameCount),
      decodedFrames: Math.max(this.decodedFrames, this.rvfcFrameCount),
      videoBytesReceived: this.videoBytesReceived,
      placeholderFramesSkipped: this.placeholderFramesSkipped,
      blackFramesSkipped: this.blackFramesSkipped,
      partialJoinRecovered: this.partialJoinRecovered || undefined,
      lastError: this.lastError,
      joinedTs: this.joinedTs,
      remoteOnlineTs: this.remoteOnlineTs,
      firstDecodeCallbackTs: this.firstDecodeCallbackTs,
      firstRealDimTs: this.firstRealDimTs,
      firstFrameTs: this.firstFrameTs,
    });
  }

  private clearTimers(): void {
    if (this.firstFrameTimer !== null) {
      window.clearTimeout(this.firstFrameTimer);
      this.firstFrameTimer = null;
    }
    if (this.framePollTimer !== null) {
      window.clearInterval(this.framePollTimer);
      this.framePollTimer = null;
    }
    for (const t of this.pendingBindTimers) {
      window.clearTimeout(t);
    }
    this.pendingBindTimers = [];
  }

  private scheduleTimer(fn: () => void, ms: number): void {
    const id = window.setTimeout(() => {
      this.pendingBindTimers = this.pendingBindTimers.filter((t) => t !== id);
      fn();
    }, ms);
    this.pendingBindTimers.push(id);
  }

  private armFirstFrameWatchdog(timeoutMs?: number): void {
    const resolvedMs = timeoutMs ?? this.cb.watchdogMs ?? DEFAULT_WATCHDOG_MS;
    if (this.firstFrameTimer !== null) {
      window.clearTimeout(this.firstFrameTimer);
    }
    this.waitingTimeout = false;
    this.firstFrameTimer = window.setTimeout(() => {
      this.firstFrameTimer = null;
      if (this.channelActive && !this.firstFrameRendered) {
        this.waitingTimeout = true;
        this.cb.onLog(
          "warn",
          `⏳ 等待微度真实主播画面已超 ${Math.round(resolvedMs / 1000)} 秒（当前保持高清底图无黑屏），可点击「重新订阅」或「结束下播」`
        );
        this.emitState();
      }
    }, resolvedMs);
  }

  private syncInboundFrameCounters(): { presented: number; decoded: number } {
    const counts = readElementFrameCounts(this.videoEl);
    this.presentedFrames = Math.max(this.presentedFrames, counts.presented, this.rvfcFrameCount);
    this.decodedFrames = Math.max(this.decodedFrames, counts.decoded, this.rvfcFrameCount);
    return { presented: this.presentedFrames, decoded: this.decodedFrames };
  }

  private markFirstFrameIfReady(fromNewFrame = false): void {
    const v = this.videoEl;
    if (!v || !this.channelActive) return;
    // Guard against stale playing events after remote host went offline!
    if (!this.remoteOnline && !this.remoteVideoSubscribed) return;

    const vw = v.videoWidth || 0;
    const vh = v.videoHeight || 0;
    const { presented } = this.syncInboundFrameCounters();

    if ((vw > 0 || fromNewFrame) && !this.firstDecodeCallbackTs) {
      this.firstDecodeCallbackTs = Date.now();
    }

    // Reject WebRTC 2x2 / tiny placeholder tracks so preview portrait stays crisp (zero 11s black screen!)
    if (vw > 0 && vh > 0 && (vw < MIN_REAL_VIDEO_DIM || vh < MIN_REAL_VIDEO_DIM)) {
      const firstPlaceholder = this.placeholderFramesSkipped === 0;
      this.placeholderFramesSkipped += 1;
      if (firstPlaceholder) {
        this.cb.onLog(
          "info",
          `⏳ 已收到微度 ${vw}×${vh} 占位流，保持高清预览底图等待真实人像渲染（消除黑屏）...`
        );
        // Extend watchdog while real Vidu GPU warms up after 2x2 placeholder arrives
        this.armFirstFrameWatchdog(this.cb.watchdogMs ?? 28000);
        this.emitState();
      }
      return;
    }

    // Require actual usable video dimensions & decoded frame data before revealing the <video> layer!
    if (vw >= MIN_REAL_VIDEO_DIM && vh >= MIN_REAL_VIDEO_DIM && v.readyState >= 2) {
      if (!this.firstRealDimTs) {
        this.firstRealDimTs = Date.now();
      }
      // After a previous offline/resubscribe cycle, require a brand-new frame so cached dimensions never false-trigger!
      if (this.subscribeEpoch > 0) {
        const hasFreshFrame =
          fromNewFrame ||
          presented > this.baselinePresentedFrames ||
          this.rvfcFrameCount > this.baselineRvfcFrames;
        if (!hasFreshFrame) return;
      }

      // Skip solid-black GPU warm-up frames until real lit host frame arrives (with dark-scene safety cap)!
      const elapsedOnRealDim = Date.now() - this.firstRealDimTs;
      if (!this.firstFrameRendered && elapsedOnRealDim < DARK_SCENE_SAFETY_MS && !this.isFrameNonBlack(v)) {
        const firstBlack = this.blackFramesSkipped === 0;
        this.blackFramesSkipped += 1;
        if (firstBlack) {
          this.cb.onLog(
            "info",
            `⏳ 已接入 ${vw}×${vh} 流，检测到云端预热黑帧，继续保持高清预览底图等待首帧人像...`
          );
          this.emitState();
        }
        return;
      }

      this.videoWidth = vw;
      this.videoHeight = vh;
      if (!this.firstFrameRendered) {
        this.firstFrameRendered = true;
        this.waitingTimeout = false;
        this.firstFrameTs = Date.now();
        this.lastFrameAdvanceTs = this.firstFrameTs;
        this.autoResubscribeAttempts = 0;
        if (this.firstFrameTimer !== null) {
          window.clearTimeout(this.firstFrameTimer);
          this.firstFrameTimer = null;
        }
        const skipNote =
          this.placeholderFramesSkipped > 0 || this.blackFramesSkipped > 0
            ? ` · 已过滤占位/黑帧 ${this.placeholderFramesSkipped + this.blackFramesSkipped} 次`
            : "";
        this.cb.onLog(
          "info",
          `✓ 微度实时主播清晰首帧已呈现 (${vw}×${vh} · 已呈现 ${Math.max(1, presented)} 帧${skipNote})`
        );
        this.emitState();
      }
    }
  }

  private attachVideoFrameObservers(videoEl: HTMLVideoElement): void {
    if (this.detachVideoListeners) {
      this.detachVideoListeners();
      this.detachVideoListeners = null;
    }
    const onCheck = () => this.markFirstFrameIfReady(false);
    videoEl.addEventListener("loadeddata", onCheck);
    videoEl.addEventListener("playing", onCheck);
    videoEl.addEventListener("resize", onCheck);
    videoEl.addEventListener("canplay", onCheck);

    let rvfcActive = true;
    let rvfcId: number | null = null;
    const anyVid = videoEl as HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: () => void) => number;
      cancelVideoFrameCallback?: (id: number) => void;
    };
    const scheduleRvfc = () => {
      if (!rvfcActive || typeof anyVid.requestVideoFrameCallback !== "function") return;
      try {
        rvfcId = anyVid.requestVideoFrameCallback(() => {
          rvfcId = null;
          if (!rvfcActive) return;
          this.rvfcFrameCount += 1;
          this.lastFrameAdvanceTs = Date.now();
          this.autoResubscribeAttempts = 0;
          this.markFirstFrameIfReady(true);
          scheduleRvfc();
        });
      } catch {}
    };
    scheduleRvfc();

    if (this.framePollTimer !== null) {
      window.clearInterval(this.framePollTimer);
    }
    let pollTick = 0;
    this.framePollTimer = window.setInterval(() => {
      pollTick += 1;
      if (!this.firstFrameRendered) {
        this.markFirstFrameIfReady(false);
      } else if (pollTick % 5 === 0) {
        // Every ~1s while live, update presented/decoded frame counters and detect network freeze/blackout!
        const prev = this.presentedFrames;
        this.syncInboundFrameCounters();
        if (this.presentedFrames !== prev) {
          this.lastFrameAdvanceTs = Date.now();
          this.autoResubscribeAttempts = 0;
          this.emitState();
        } else if (this.channelActive && this.lastFrameAdvanceTs > 0) {
          const v = this.videoEl;
          const stalledMs = Date.now() - this.lastFrameAdvanceTs;
          const surfaceLost = Boolean(!v || v.videoWidth < MIN_REAL_VIDEO_DIM || v.readyState < 2);
          if (surfaceLost || stalledMs >= ViduRtcPlayer.FREEZE_FALLBACK_MS) {
            this.handleLiveStreamFreeze(
              surfaceLost ? "视频流尺寸丢失，自动切回高清底图防白/黑屏" : `视频流停帧 ${Math.round(stalledMs / 1000)}s，自动切回高清底图并尝试重连`
            );
          }
        }
      }
    }, 200);

    this.detachVideoListeners = () => {
      rvfcActive = false;
      videoEl.removeEventListener("loadeddata", onCheck);
      videoEl.removeEventListener("playing", onCheck);
      videoEl.removeEventListener("resize", onCheck);
      videoEl.removeEventListener("canplay", onCheck);
      if (rvfcId !== null && typeof anyVid.cancelVideoFrameCallback === "function") {
        try {
          anyVid.cancelVideoFrameCallback(rvfcId);
        } catch {}
      }
    };
  }

  private async applyOutputSinkToMediaEl(el: HTMLMediaElement | null, deviceId: string): Promise<boolean> {
    if (!el) return false;
    const anyEl = el as HTMLMediaElement & { setSinkId?: (id: string) => Promise<void> };
    if (typeof anyEl.setSinkId !== "function") return false;
    try {
      await anyEl.setSinkId(deviceId || "");
      return true;
    } catch {
      return false;
    }
  }

  private releaseArtcAudio(uid: string): void {
    const pending = this.pendingArtcAudio.get(uid);
    this.pendingArtcAudio.delete(uid);
    if (pending) {
      pending.element.pause();
      pending.element.srcObject = null;
    }

    const route = this.artcAudioRoutes.get(uid);
    this.artcAudioRoutes.delete(uid);
    if (route) {
      route.element.pause();
      route.element.srcObject = null;
      try {
        this.engine?.setRemoteAudioVolume?.(uid, 100);
      } catch {}
    }
  }

  private async routeArtcAudio(uid: string): Promise<boolean> {
    if (!this.allowRemoteAudio) return false;
    const engine = this.engine;
    const deviceId = this.outputDeviceId;
    if (
      this.kind !== "artc" || !deviceId || !uid ||
      typeof engine?.getAudioTrack !== "function" || typeof engine.setRemoteAudioVolume !== "function"
    ) return false;

    const active = this.artcAudioRoutes.get(uid);
    if (this.pendingArtcAudio.get(uid)?.deviceId === deviceId) {
      return active?.deviceId === deviceId;
    }
    const previousPending = this.pendingArtcAudio.get(uid);
    if (previousPending) {
      previousPending.element.pause();
      previousPending.element.srcObject = null;
    }

    // AliRTC's own audio element is detached, and some playout configurations
    // use an SDK-owned AudioContext. Use the subscribed receiver track directly.
    const element = document.createElement("audio");
    const pending = { element, deviceId };
    this.pendingArtcAudio.set(uid, pending);
    const current = () =>
      this.engine === engine && this.outputDeviceId === deviceId && this.pendingArtcAudio.get(uid) === pending;

    let installed = false;
    try {
      const track = await engine.getAudioTrack(uid);
      if (!current() || track?.kind !== "audio" || track.readyState === "ended") return false;
      if (active?.deviceId === deviceId && active.track === track && !active.element.paused) return true;
      if (!(await this.applyOutputSinkToMediaEl(element, deviceId)) || !current()) {
        throw new Error("浏览器无法选择此播放设备");
      }
      element.srcObject = new MediaStream([track]);
      await element.play();
      if (!current()) return false;
      engine.setRemoteAudioVolume(uid, 0);
      if (active) {
        active.element.pause();
        active.element.srcObject = null;
      }
      this.artcAudioRoutes.set(uid, { element, deviceId, track });
      installed = true;
      track.addEventListener("ended", () => {
        if (this.artcAudioRoutes.get(uid)?.element === element) this.releaseArtcAudio(uid);
      }, { once: true });
      this.cb.onLog("info", "微度远端音轨已定向到选定播放设备");
      return true;
    } catch (err) {
      if (current()) this.cb.onLog("warn", `微度远端音频定向失败: ${String(err)}`);
      return false;
    } finally {
      if (this.pendingArtcAudio.get(uid) === pending) this.pendingArtcAudio.delete(uid);
      if (!installed) {
        element.pause();
        element.srcObject = null;
      }
    }
  }

  private async applyOutputSinkEverywhere(deviceId: string): Promise<number> {
    if (!this.allowRemoteAudio) return 0;
    let applied = 0;
    const e = this.engine;
    if (this.kind === "artc") {
      if (!deviceId) {
        for (const uid of new Set([...this.artcAudioRoutes.keys(), ...this.pendingArtcAudio.keys()])) {
          this.releaseArtcAudio(uid);
        }
        return 0;
      }
      const users: string[] = typeof e?.getOnlineRemoteUsers === "function"
        ? e.getOnlineRemoteUsers()
        : [this.lastRemoteUid];
      const results = await Promise.all(users.map((uid) => this.routeArtcAudio(uid)));
      return results.filter(Boolean).length;
    }
    if (this.kind === "trtc" && typeof e?.setCurrentSpeaker === "function") {
      try {
        await e.setCurrentSpeaker(deviceId || "default");
        applied += 1;
      } catch {
        // Fall back to media elements if the SDK rejects the target.
      }
    }
    if (await this.applyOutputSinkToMediaEl(this.videoEl, deviceId)) {
      applied += 1;
    }
    if (typeof document !== "undefined") {
      const mediaEls = document.querySelectorAll("audio, video");
      for (const el of Array.from(mediaEls)) {
        if (el === this.videoEl) continue;
        if (await this.applyOutputSinkToMediaEl(el as HTMLMediaElement, deviceId)) {
          applied += 1;
        }
      }
    }
    return applied;
  }

  private ensureAudioSinkObserver(): void {
    if (this.kind === "artc" || this.audioSinkObserver || !this.outputDeviceId || typeof MutationObserver === "undefined" || typeof document === "undefined") {
      return;
    }
    const obs = new MutationObserver((mutations) => {
      if (!this.outputDeviceId) return;
      for (const m of mutations) {
        for (const node of Array.from(m.addedNodes)) {
          if (node.nodeType !== 1) continue;
          const el = node as HTMLElement;
          if (el.tagName === "AUDIO" || el.tagName === "VIDEO") {
            void this.applyOutputSinkToMediaEl(el as HTMLMediaElement, this.outputDeviceId);
          } else if (typeof el.querySelectorAll === "function") {
            for (const sub of Array.from(el.querySelectorAll("audio, video"))) {
              void this.applyOutputSinkToMediaEl(sub as HTMLMediaElement, this.outputDeviceId);
            }
          }
        }
      }
    });
    obs.observe(document.body, { childList: true, subtree: true });
    this.audioSinkObserver = obs;
  }

  async setOutputDevice(deviceId: string): Promise<{ ok: boolean; appliedCount: number }> {
    this.outputDeviceId = deviceId || "";
    if (this.outputDeviceId && this.channelActive) {
      this.ensureAudioSinkObserver();
    } else if (!this.outputDeviceId && this.audioSinkObserver) {
      this.audioSinkObserver.disconnect();
      this.audioSinkObserver = null;
    }
    const appliedCount = await this.applyOutputSinkEverywhere(this.outputDeviceId);
    return { ok: true, appliedCount };
  }

  async join(rtc: ViduRtcCredentials, videoEl: HTMLVideoElement, allowRemoteAudio = true): Promise<void> {
    await this.leave();
    this.allowRemoteAudio = allowRemoteAudio;
    const mySeq = ++this.sessionSeq;
    this.videoEl = videoEl;
    this.channelActive = true;
    this.lastError = undefined;
    this.partialJoinRecovered = false;
    // Always clear any stale srcObject BEFORE AliRTC/TRTC binds remote tracks!
    try {
      videoEl.srcObject = null;
    } catch {}
    // AliRTC 7.1.9 renders remote video MUTED on <video> (and plays remote audio on its own internal <audio> element)!
    // Keeping <video> muted for AliRTC prevents Chrome autoplay rejection & decoder restarts!
    videoEl.muted = rtc.provider === "artc" || !allowRemoteAudio;
    videoEl.volume = 1.0;
    this.attachVideoFrameObservers(videoEl);
    if (this.outputDeviceId && rtc.provider === "trtc") {
      this.ensureAudioSinkObserver();
      void this.applyOutputSinkEverywhere(this.outputDeviceId);
    }
    // Start the first-frame watchdog immediately upon receiving RTC credentials!
    this.armFirstFrameWatchdog();
    this.emitState();

    try {
      if (rtc.provider === "trtc") {
        await this.joinTrtc(rtc, videoEl, mySeq);
      } else if (rtc.provider === "artc") {
        await this.joinArtc(rtc, videoEl, mySeq);
      } else {
        throw new Error(`暂不支持的 Vidu RTC provider: ${rtc.provider}（请使用托管 artc/trtc）`);
      }
    } catch (err) {
      this.channelActive = false;
      this.clearTimers();
      this.lastError = err instanceof Error ? err.message : String(err);
      this.emitState();
      throw err;
    }
  }

  private installGlobalAutoUnmute(): void {
    if (this.detachGestureUnmute || typeof window === "undefined" || typeof window.addEventListener !== "function") {
      return;
    }
    const unlock = () => {
      if (this.detachGestureUnmute) {
        this.detachGestureUnmute();
        this.detachGestureUnmute = null;
      }
      if (this.channelActive && this.needsAudioClick) {
        this.tryPlayVideo(true);
      }
    };
    window.addEventListener("pointerdown", unlock, { passive: true });
    window.addEventListener("click", unlock, { passive: true });
    window.addEventListener("keydown", unlock, { passive: true });
    this.detachGestureUnmute = () => {
      window.removeEventListener("pointerdown", unlock);
      window.removeEventListener("click", unlock);
      window.removeEventListener("keydown", unlock);
    };
  }

  private tryPlayVideo(userInitiated = false): void {
    const v = this.videoEl;
    if (!v) return;
    if (this.kind === "artc") {
      // AliRTC 7.1.9 plays VIDEO muted on <video> and AUDIO on its internal <audio> element!
      // Never force v.muted = false on AliRTC <video> (that caused false NotAllowedError banners & play resets!).
      v.muted = true;
      const p = v.play?.();
      if (p && typeof p.then === "function") {
        p.then(() => {
          this.markFirstFrameIfReady(false);
          this.emitState();
        }).catch(() => {});
      }
      if (userInitiated) {
        this.needsAudioClick = false;
        this.audioPlaybackState = "playing_unmuted";
        if (this.detachGestureUnmute) {
          this.detachGestureUnmute();
          this.detachGestureUnmute = null;
        }
        try {
          if (this.primeAudioCtx && this.primeAudioCtx.state === "suspended") {
            void this.primeAudioCtx.resume().catch(() => {});
          }
        } catch {}
        this.emitState();
      }
      return;
    }

    // TRTC can render video with its accompanying track disabled in monitor mode.
    if (!this.allowRemoteAudio) {
      v.muted = true;
      void v.play?.()?.catch(() => {});
      return;
    }
    v.muted = false;
    v.volume = 1.0;
    const p = v.play?.();
    if (p && typeof p.then === "function") {
      p.then(() => {
        this.needsAudioClick = false;
        this.audioPlaybackState = "playing_unmuted";
        if (this.detachGestureUnmute) {
          this.detachGestureUnmute();
          this.detachGestureUnmute = null;
        }
        this.markFirstFrameIfReady(false);
        this.emitState();
      }).catch(() => {
        v.muted = true;
        try {
          const mp = v.play?.();
          if (mp && typeof mp.catch === "function") mp.catch(() => {});
        } catch {}
        this.needsAudioClick = true;
        this.audioPlaybackState = "blocked_muted";
        this.installGlobalAutoUnmute();
        this.markFirstFrameIfReady(false);
        this.emitState();
      });
    } else {
      this.needsAudioClick = false;
      this.audioPlaybackState = "playing_unmuted";
      this.markFirstFrameIfReady(false);
    }
  }

  private handleLiveStreamFreeze(reason: string): void {
    if (!this.channelActive || !this.firstFrameRendered) return;
    // Immediately reveal the crisp HD preview canvas underneath so Douyin viewers NEVER see white/black screen!
    this.firstFrameRendered = false;
    this.subscribeEpoch += 1;
    const counts = readElementFrameCounts(this.videoEl);
    this.baselinePresentedFrames = Math.max(this.presentedFrames, counts.presented);
    this.baselineRvfcFrames = this.rvfcFrameCount;
    this.cb.onLog("warn", `🛡 ${reason}`);
    this.emitState();

    if (this.autoResubscribeAttempts < ViduRtcPlayer.MAX_AUTO_RESUBSCRIBE && this.lastRemoteUid) {
      const attempt = ++this.autoResubscribeAttempts;
      const delayMs = attempt === 1 ? 1500 : attempt === 2 ? 4000 : 8000;
      const seq = this.sessionSeq;
      this.cb.onLog("info", `🔄 网络抖动自动恢复中（第 ${attempt}/${ViduRtcPlayer.MAX_AUTO_RESUBSCRIBE} 次，${delayMs / 1000}s 后重订）...`);
      this.scheduleTimer(() => {
        if (seq !== this.sessionSeq || !this.channelActive || this.firstFrameRendered) return;
        this.resubscribe();
      }, delayMs);
    }
  }

  unmuteAndPlay(): void {
    this.tryPlayVideo(true);
  }

  resubscribe(): void {
    if (!this.engine || !this.videoEl) return;
    this.waitingTimeout = false;
    this.armFirstFrameWatchdog();
    if (this.kind === "artc" && this.lastRemoteUid) {
      this.cb.onLog("info", `🔄 正在重新绑定 AliRTC 主播视频轨 (uid=${this.lastRemoteUid})...`);
      try {
        // Strictly bind camera track (streamType=1) so it is never overwritten by empty screen view!
        this.engine.setRemoteViewConfig(this.videoEl, this.lastRemoteUid, 1);
      } catch (err) {
        this.cb.onLog("warn", `重新绑定视频轨提示: ${String(err)}`);
      }
      this.tryPlayVideo();
    } else {
      this.tryPlayVideo();
    }
    this.emitState();
  }

  private async destroyEngineInstance(engine: any): Promise<void> {
    if (!engine) return;
    try {
      await engine.leaveChannel?.();
    } catch {}
    try {
      engine.destroy?.();
    } catch {}
  }

  private async configureArtcSubscriberOnly(engine: any): Promise<void> {
    // Official AliRTC Web SDK 7.1.9 on-demand publish control:
    // publishLocalAudioStream(false) & publishLocalVideoStream(false) MUST be called before joinChannel!
    // (The old setDefaultPublishLocal* names do NOT exist in 7.1.9 and caused accidental startPublish crashes!)
    if (
      typeof engine.publishLocalAudioStream !== "function" ||
      typeof engine.publishLocalVideoStream !== "function"
    ) {
      const msg = "AliRTC SDK 缺少 publishLocalAudioStream/publishLocalVideoStream，已阻止观众端误入推流分支";
      this.cb.onLog("error", msg);
      throw new Error(msg);
    }
    await engine.publishLocalAudioStream(false);
    await engine.publishLocalVideoStream(false);

    if (typeof engine.isLocalAudioStreamPublished === "function" && engine.isLocalAudioStreamPublished()) {
      throw new Error("AliRTC 关闭本地音频推流未生效，已阻止入会");
    }
    if (typeof engine.isLocalVideoStreamPublished === "function" && engine.isLocalVideoStreamPublished()) {
      throw new Error("AliRTC 关闭本地视频推流未生效，已阻止入会");
    }

    if (typeof engine.setChannelProfile === "function") {
      try {
        await engine.setChannelProfile("communication");
      } catch (err) {
        this.cb.onLog("warn", `setChannelProfile 警告: ${String(err)}`);
      }
    }
    if (typeof engine.setDefaultSubscribeAllRemoteAudioStreams === "function") {
      await engine.setDefaultSubscribeAllRemoteAudioStreams(this.allowRemoteAudio);
    } else if (!this.allowRemoteAudio) {
      throw new Error("当前 AliRTC SDK 无法关闭远端音频订阅");
    } else {
      this.cb.onLog("warn", "AliRTC SDK 缺少 setDefaultSubscribeAllRemoteAudioStreams");
    }
    if (typeof engine.setDefaultSubscribeAllRemoteVideoStreams === "function") {
      await engine.setDefaultSubscribeAllRemoteVideoStreams(true);
    } else {
      this.cb.onLog("warn", "AliRTC SDK 缺少 setDefaultSubscribeAllRemoteVideoStreams");
    }
  }

  private async joinArtc(rtc: ViduRtcCredentials, videoEl: HTMLVideoElement, mySeq: number): Promise<void> {
    const win = window as unknown as Record<string, any>;
    if (!win.AliRtcEngine) {
      this.cb.onLog("info", "正在按需加载 AliRTC Web SDK...");
      await loadScriptOnce(ALIRTC_SDK_URL);
    }
    if (mySeq !== this.sessionSeq) return;
    const AliRtcEngine = win.AliRtcEngine;
    if (!AliRtcEngine) throw new Error("AliRTC SDK 未就绪，请检查网络连通性 (g.alicdn.com)");

    try {
      const sup = await AliRtcEngine.isSupported();
      if (sup && sup.support === false) {
        throw new Error(`当前浏览器不支持 AliRTC: ${sup.reason || "unsupported"}`);
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes("不支持")) throw err;
    }

    try {
      AliRtcEngine.setLogLevel(0);
    } catch {}

    const setupEngine = async () => {
      const engine = AliRtcEngine.getInstance();
      this.engine = engine;
      this.kind = "artc";

      // Critical AliRTC 7.1.9 fix:
      // 1. Bind ONLY camera track (streamType=1) to videoEl (never overwrite with screen streamType=2!).
      // 2. Do NOT repeatedly call setRemoteViewConfig once videoEl.srcObject is already bound with a live video track,
      //    because AliRTC's internal Is() runs d.load() on every call and resets the video decoder back to black!
      const hasBoundVideoTrack = () => {
        const s = videoEl.srcObject as MediaStream | null;
        return Boolean(s && typeof s.getVideoTracks === "function" && s.getVideoTracks().length > 0);
      };

      const bindRemoteCamera = (uid: string, force = false) => {
        if (mySeq !== this.sessionSeq || this.engine !== engine) return;
        this.lastRemoteUid = uid;
        if (!force && hasBoundVideoTrack()) {
          if (videoEl.paused) this.tryPlayVideo(false);
          return;
        }
        try {
          engine.setRemoteViewConfig(videoEl, uid, 1);
        } catch {}
      };

      const bindRemoteScreen = (uid: string) => {
        if (mySeq !== this.sessionSeq || this.engine !== engine) return;
        try {
          engine.setRemoteViewConfig(videoEl, uid, 2);
        } catch {}
      };

      engine.on("remoteUserOnLineNotify", (uid: string) => {
        if (mySeq !== this.sessionSeq) return;
        this.remoteOnline = true;
        this.remoteOnlineTs = Date.now();
        this.lastRemoteUid = uid;
        this.audioPlaybackState = this.allowRemoteAudio
          ? this.needsAudioClick ? "blocked_muted" : "playing_unmuted"
          : "idle";
        this.cb.onLog("info", `✓ 微度数字人推流端已上线 (uid=${uid})，等待清晰画面渲染...`);
        this.emitState();
        bindRemoteCamera(uid, true);
        // Only retry binding if srcObject still hasn't received a video track!
        this.scheduleTimer(() => {
          if (!this.firstFrameRendered && this.remoteOnline && !hasBoundVideoTrack()) {
            bindRemoteCamera(uid, true);
          }
        }, 1200);
      });
      engine.on("audioSubscribeStateChanged", (uid: string, _oldState: number, newState: number) => {
        if (mySeq !== this.sessionSeq || this.engine !== engine) return;
        if (newState === 3) {
          void this.routeArtcAudio(uid);
        } else if (newState === 0 || newState === 1) {
          this.releaseArtcAudio(uid);
        }
      });
      engine.on("remoteAudioAutoPlayFail", (uid: string) => {
        if (mySeq !== this.sessionSeq || !this.allowRemoteAudio) return;
        this.needsAudioClick = true;
        this.audioPlaybackState = "blocked_muted";
        this.installGlobalAutoUnmute();
        this.cb.onLog("warn", `🔇 浏览器拦截了微度远端自动出声 (uid=${uid})，点击页面任意处或右上角开声按钮即可恢复`);
        this.emitState();
      });
      engine.on("remoteVideoAutoPlayFail", (uid: string) => {
        if (mySeq !== this.sessionSeq) return;
        this.cb.onLog("warn", `视频自动播放受限 (uid=${uid})，正在静音重拉视频...`);
        this.tryPlayVideo(false);
      });
      engine.on("remoteUserOffLineNotify", (uid: string) => {
        if (mySeq !== this.sessionSeq) return;
        this.releaseArtcAudio(uid);
        this.remoteOnline = false;
        this.remoteVideoSubscribed = false;
        this.firstFrameRendered = false;
        // Bump subscribeEpoch & snapshot frame counters so stale playing events on cached video dimensions
        // can NEVER re-trigger firstFrameRendered after remote host leaves!
        this.subscribeEpoch += 1;
        const counts = readElementFrameCounts(this.videoEl);
        this.baselinePresentedFrames = Math.max(this.presentedFrames, counts.presented);
        this.baselineRvfcFrames = this.rvfcFrameCount;
        this.cb.onLog("warn", `微度数字人推流端已离线 (uid=${uid})`);
        this.emitState();
      });
      engine.on("videoSubscribeStateChanged", (uid: string, oldState: number, newState: number) => {
        if (mySeq !== this.sessionSeq) return;
        if (newState === 3) {
          this.remoteOnline = true;
          this.remoteVideoSubscribed = true;
          if (!this.remoteOnlineTs) this.remoteOnlineTs = Date.now();
          // Re-bind only if video track isn't already attached (don't call d.load() on a playing stream!)
          bindRemoteCamera(uid, false);
        } else if (newState === 0 || newState === 1) {
          this.remoteVideoSubscribed = false;
          if (this.firstFrameRendered) {
            this.handleLiveStreamFreeze(`AliRTC 视频订阅中断 (${oldState}→${newState})，已保护切回高清底图`);
          }
        }
        this.cb.onLog("info", `AliRTC 相机视频订阅状态 uid=${uid}: ${oldState}→${newState}`);
        this.emitState();
      });
      engine.on("screenShareSubscribeStateChanged", (uid: string, oldState: number, newState: number) => {
        if (mySeq !== this.sessionSeq) return;
        if (newState === 3) {
          this.remoteOnline = true;
          this.remoteVideoSubscribed = true;
          bindRemoteScreen(uid);
        }
        this.cb.onLog("info", `AliRTC 屏幕流订阅状态 uid=${uid}: ${oldState}→${newState}`);
      });
      engine.on("error", (err: any) => {
        if (mySeq !== this.sessionSeq) return;
        const msg = err?.message || err?.code || String(err);
        this.lastError = `AliRTC error: ${msg}`;
        this.cb.onLog("warn", `AliRTC 运行提示: ${msg}`);
        this.emitState();
      });
      engine.on("bye", (code: number) => {
        if (mySeq !== this.sessionSeq) return;
        this.cb.onLog("warn", `AliRTC bye (code=${code})`);
        if (this.firstFrameRendered) {
          this.handleLiveStreamFreeze(`AliRTC 连接断开 (bye=${code})，已保护切回高清底图`);
        }
      });
      engine.on("connectionStateChange", (state: any) => {
        if (mySeq !== this.sessionSeq) return;
        const st = String(state?.current || state || "").toUpperCase();
        if (st.includes("DISCONNECT") || st.includes("FAILED") || st.includes("RECONNECT")) {
          this.cb.onLog("warn", `AliRTC 网络状态波动: ${st}`);
          if (this.firstFrameRendered) {
            this.handleLiveStreamFreeze(`网络状态变化 (${st})，已切回底图防断流白屏`);
          }
        }
      });

      try {
        await this.configureArtcSubscriberOnly(engine);
      } catch (cfgErr) {
        await this.destroyEngineInstance(engine);
        if (this.engine === engine) this.engine = null;
        throw cfgErr;
      }
      return engine;
    };

    let firstErr: unknown = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (mySeq !== this.sessionSeq) return;
      const engine = await setupEngine();
      try {
        await engine.joinChannel(rtc.token, rtc.userId);
        if (mySeq !== this.sessionSeq) return;
        this.joined = true;
        this.joinedTs = Date.now();
        this.lastError = undefined;
        this.cb.onLog("info", `✓ 已加入微度托管 AliRTC 频道 (${rtc.channelId})，等待数字人视频首帧...`);
        this.markFirstFrameIfReady(false);
        this.emitState();
        return;
      } catch (err) {
        if (mySeq !== this.sessionSeq) return;
        if (!firstErr) firstErr = err;
        const errMsg = err instanceof Error ? err.message : String(err);
        this.cb.onLog("warn", `AliRTC 第 ${attempt} 次入会异常: ${errMsg}`);

        // Partial-join recovery: if signaling ALREADY joined and the remote Vidu host is online/subscribed,
        // DO NOT blindly re-call joinChannel on the same engine (which only throws "already joined")!
        // Recover the active subscriber session immediately so real video frames are never hidden!
        if (this.remoteOnline || this.remoteVideoSubscribed) {
          this.joined = true;
          this.joinedTs = Date.now();
          this.partialJoinRecovered = true;
          this.lastError = `部分入会恢复（原始异常：${errMsg}）`;
          this.cb.onLog(
            "warn",
            `⚠ joinChannel 异常后检测到远端主播已在线/已订阅，按部分入会恢复视频订阅（不再重复 joinChannel）`
          );
          if (this.lastRemoteUid) {
            try {
              engine.setRemoteViewConfig(videoEl, this.lastRemoteUid, 1);
            } catch {}
            this.tryPlayVideo();
          }
          this.markFirstFrameIfReady(false);
          this.emitState();
          return;
        }

        // Cleanly tear down the failed engine instance before retry or exit!
        await this.destroyEngineInstance(engine);
        if (this.engine === engine) this.engine = null;
        if (attempt === 1) {
          await new Promise((r) => window.setTimeout(r, 1200));
        }
      }
    }

    // Preserve the FIRST real exception rather than masking it with secondary errors!
    const rootMsg = firstErr instanceof Error ? firstErr.message : String(firstErr);
    throw new Error(`AliRTC 入会失败: ${rootMsg}`);
  }

  private async joinTrtc(rtc: ViduRtcCredentials, videoEl: HTMLVideoElement, mySeq: number): Promise<void> {
    const win = window as unknown as Record<string, any>;
    if (!win.TRTC) {
      this.cb.onLog("info", "正在按需加载 TRTC Web SDK...");
      await loadScriptOnce(TRTC_SDK_URL);
    }
    if (mySeq !== this.sessionSeq) return;
    const TRTC = win.TRTC;
    if (!TRTC) throw new Error("TRTC SDK 未就绪");

    const client = TRTC.create();
    this.engine = client;
    this.kind = "trtc";

    client.on(TRTC.EVENT.REMOTE_USER_ENTER, (e: { userId: string }) => {
      if (mySeq !== this.sessionSeq) return;
      this.remoteOnline = true;
      this.remoteOnlineTs = Date.now();
      this.lastRemoteUid = e.userId;
      this.cb.onLog("info", `✓ 微度 TRTC 推流端进入 (${e.userId})`);
      this.emitState();
    });
    client.on(TRTC.EVENT.REMOTE_USER_EXIT, (e: { userId: string }) => {
      if (mySeq !== this.sessionSeq) return;
      this.remoteOnline = false;
      this.remoteVideoSubscribed = false;
      this.firstFrameRendered = false;
      this.subscribeEpoch += 1;
      const counts = readElementFrameCounts(this.videoEl);
      this.baselinePresentedFrames = Math.max(this.presentedFrames, counts.presented);
      this.baselineRvfcFrames = this.rvfcFrameCount;
      this.cb.onLog("warn", `微度 TRTC 推流端离开 (${e.userId})`);
      this.emitState();
    });
    client.on(TRTC.EVENT.REMOTE_VIDEO_AVAILABLE, async (e: { userId: string; streamType: string }) => {
      if (mySeq !== this.sessionSeq) return;
      try {
        this.remoteOnline = true;
        this.remoteVideoSubscribed = true;
        const container = videoEl.parentElement || videoEl;
        await client.startRemoteVideo({
          userId: e.userId,
          streamType: e.streamType,
          view: container,
          option: { fillMode: "contain" },
        });
        this.tryPlayVideo();
      } catch (err) {
        this.cb.onLog("error", `TRTC 订阅远端视频失败: ${String(err)}`);
      }
    });

    await client.enterRoom({
      strRoomId: rtc.channelId,
      scene: "rtc",
      sdkAppId: Number(rtc.appId),
      userId: rtc.userId,
      userSig: rtc.token,
      ...(this.allowRemoteAudio ? {} : { autoReceiveAudio: false }),
    });
    if (mySeq !== this.sessionSeq) return;
    this.joined = true;
    this.joinedTs = Date.now();
    this.cb.onLog("info", `✓ 已加入微度托管 TRTC 房间 (${rtc.channelId})`);
    this.markFirstFrameIfReady(false);
    this.emitState();
  }

  async leave(): Promise<void> {
    this.sessionSeq += 1;
    this.clearTimers();
    if (this.detachVideoListeners) {
      this.detachVideoListeners();
      this.detachVideoListeners = null;
    }
    if (this.detachGestureUnmute) {
      this.detachGestureUnmute();
      this.detachGestureUnmute = null;
    }
    if (this.audioSinkObserver) {
      this.audioSinkObserver.disconnect();
      this.audioSinkObserver = null;
    }
    for (const uid of new Set([...this.artcAudioRoutes.keys(), ...this.pendingArtcAudio.keys()])) {
      this.releaseArtcAudio(uid);
    }
    const e = this.engine;
    const k = this.kind;
    this.engine = null;
    this.kind = "";
    this.channelActive = false;
    this.joined = false;
    this.remoteOnline = false;
    this.remoteVideoSubscribed = false;
    this.firstFrameRendered = false;
    this.waitingTimeout = false;
    this.needsAudioClick = false;
    this.audioPlaybackState = "idle";
    this.partialJoinRecovered = false;
    this.lastError = undefined;
    this.videoWidth = 0;
    this.videoHeight = 0;
    this.presentedFrames = 0;
    this.decodedFrames = 0;
    this.videoBytesReceived = 0;
    this.placeholderFramesSkipped = 0;
    this.blackFramesSkipped = 0;
    this.rvfcFrameCount = 0;
    this.subscribeEpoch = 0;
    this.baselinePresentedFrames = 0;
    this.baselineRvfcFrames = 0;
    this.joinedTs = undefined;
    this.remoteOnlineTs = undefined;
    this.firstDecodeCallbackTs = undefined;
    this.firstRealDimTs = undefined;
    this.firstFrameTs = undefined;
    this.lastFrameAdvanceTs = 0;
    this.autoResubscribeAttempts = 0;
    this.lastRemoteUid = "";
    try {
      if (k === "trtc" && e) {
        await e.exitRoom?.();
      } else if (k === "artc" && e) {
        await e.leaveChannel?.();
      }
    } catch {}
    try {
      e?.destroy?.();
    } catch {}
    if (this.videoEl) {
      this.videoEl.srcObject = null;
    }
    this.emitState();
  }
}
