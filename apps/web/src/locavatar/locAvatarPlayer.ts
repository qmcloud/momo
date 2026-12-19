import type { AppMode, LocAvatarMediaMeta } from "@momo/protocol";
import {
  DEFAULT_PLAYOUT_CONFIG,
  decideSeekTarget,
  exceededResetBudget,
  getPlayoutConfig,
  shouldResetOnOverflow,
} from "./playoutPolicy";

const MIME_CANDIDATES = [
  'video/mp4; codecs="avc1.42E01F, mp4a.40.2"',
  'video/mp4; codecs="avc1.42E01F"',
  "video/mp4",
];

const RESET_BUDGET_WINDOW_MS = 10_000;

export interface LocAvatarPlayerStats {
  firstFrameAt: number | null;
  bufferedSec: number;
  latencySec: number;
  appendedChunks: number;
  droppedChunks: number;
  queueDepth: number;
  seekCount: number;
  resetCount: number;
  autoplayBlocked: boolean;
}

export interface LocAvatarPlayerOptions {
  video: HTMLVideoElement;
  /** Playback mode; selects default playout policy (1v1 1.0s / live 2.0s target). */
  mode?: AppMode;
  /** Override target playout latency behind the live edge (seconds). */
  targetLatencySec?: number;
  /** Keep at most this much history buffered (older data is removed to bound MSE memory). */
  maxBufferSec?: number;
  /** Only seek when latency exceeds target + margin (seconds). */
  seekMarginSec?: number;
  /** Minimum interval between hard seeks (ms). */
  minSeekIntervalMs?: number;
  /** Append queue length that triggers a pipeline reset instead of silent drop. */
  maxQueueChunks?: number;
  /** Consecutive pipeline resets allowed within 10s before giving up. */
  maxConsecutiveResets?: number;
  onFirstFrame?: () => void;
  onError?: (message: string) => void;
  onAutoplayBlocked?: () => void;
}

function pickMime(): string {
  if (typeof MediaSource === "undefined") return MIME_CANDIDATES[MIME_CANDIDATES.length - 1];
  for (const mime of MIME_CANDIDATES) {
    if (MediaSource.isTypeSupported(mime)) return mime;
  }
  return MIME_CANDIDATES[MIME_CANDIDATES.length - 1];
}

/**
 * Minimal low-latency MSE fMP4 player for the LocAvatar bridge stream
 * (H.264 baseline 2.1Mbps + AAC 96kbps fMP4, `empty_moov+default_base_moof+frag_keyframe`).
 *
 * The stream arrives as a continuous sequence of Moof/Mdat fragments behind one init segment.
 * We append fragments in order and keep playback parked `targetLatencySec` behind the live edge
 * (rate-limited forward seeks instead of constant chasing, and recoverable pipeline resets).
 */
export class LocAvatarPlayer {
  private readonly video: HTMLVideoElement;
  private readonly targetLatencySec: number;
  private readonly maxBufferSec: number;
  private readonly seekMarginSec: number;
  private readonly minSeekIntervalMs: number;
  private readonly maxQueueChunks: number;
  private readonly maxConsecutiveResets: number;
  private readonly onFirstFrame?: () => void;
  private readonly onError?: (message: string) => void;
  private readonly onAutoplayBlocked?: () => void;

  private mediaSource: MediaSource | null = null;
  private sourceBuffer: SourceBuffer | null = null;
  private objectUrl = "";
  private queue: Uint8Array<ArrayBuffer>[] = [];
  private disposed = false;
  private started = false;
  private firstFrameFired = false;
  private firstFrameAt: number | null = null;
  private syncTimer: number | null = null;
  private appendedChunks = 0;
  private droppedChunks = 0;
  private seekCount = 0;
  private resetCount = 0;
  private consecutiveResets = 0;
  private lastResetAt = 0;
  private lastSeekAt = 0;
  private lastAppendTs = 0;
  private lastProgressAt = 0;
  private lastObservedTime = 0;
  private autoplayBlocked = false;
  private mime = MIME_CANDIDATES[0];
  private pendingInit: Uint8Array<ArrayBuffer> | null = null;
  private lastInit: Uint8Array<ArrayBuffer> | null = null;
  private currentEpoch: number | null = null;
  private errorListener: (() => void) | null = null;
  private stalledListener: (() => void) | null = null;

  constructor(opts: LocAvatarPlayerOptions) {
    const policy = opts.mode ? getPlayoutConfig(opts.mode) : DEFAULT_PLAYOUT_CONFIG;
    this.video = opts.video;
    this.targetLatencySec = Math.max(0.1, opts.targetLatencySec ?? policy.targetLatencySec);
    this.maxBufferSec = Math.max(this.targetLatencySec + 2, opts.maxBufferSec ?? policy.maxBufferSec);
    this.seekMarginSec = Math.max(0.05, opts.seekMarginSec ?? policy.seekMarginSec);
    this.minSeekIntervalMs = Math.max(0, opts.minSeekIntervalMs ?? policy.minSeekIntervalMs);
    this.maxQueueChunks = Math.max(16, opts.maxQueueChunks ?? policy.maxQueueChunks);
    this.maxConsecutiveResets = Math.max(1, opts.maxConsecutiveResets ?? policy.maxConsecutiveResets);
    this.onFirstFrame = opts.onFirstFrame;
    this.onError = opts.onError;
    this.onAutoplayBlocked = opts.onAutoplayBlocked;
  }

  get isRunning(): boolean {
    return this.started && !this.disposed;
  }

  async start(): Promise<void> {
    if (this.started || this.disposed) return;
    if (typeof MediaSource === "undefined") {
      this.fail("当前浏览器不支持 Media Source Extensions");
      return;
    }
    this.mime = pickMime();
    this.started = true;
    this.createMediaSource();
    this.lastProgressAt = Date.now();
    this.errorListener = () => this.resetPipeline("video_error");
    this.stalledListener = () => {
      if (Date.now() - this.lastProgressAt > 2000) this.resetPipeline("stalled");
    };
    try {
      this.video.addEventListener("error", this.errorListener);
      this.video.addEventListener("stalled", this.stalledListener);
    } catch {}
    await this.attemptPlay();
    if (typeof setInterval === "function") {
      this.syncTimer = setInterval(() => this.syncPlayout(), 250) as unknown as number;
    }
  }

  private async attemptPlay(): Promise<void> {
    try {
      this.video.muted = false;
      this.video.volume = 1;
      await this.video.play();
      this.autoplayBlocked = false;
    } catch {
      // Autoplay with sound is blocked until the user interacts: fall back to muted playback
      // and surface a click-to-unmute indicator via onAutoplayBlocked.
      this.autoplayBlocked = true;
      try {
        this.video.muted = true;
        await this.video.play();
      } catch {}
      this.onAutoplayBlocked?.();
    }
  }

  private createMediaSource(): void {
    if (this.disposed) return;
    this.teardownMediaSource();
    const ms = new MediaSource();
    this.mediaSource = ms;
    this.objectUrl = URL.createObjectURL(ms);
    const onOpen = () => {
      if (this.disposed || this.mediaSource !== ms) return;
      try {
        const sb = ms.addSourceBuffer(this.mime);
        sb.mode = "segments";
        sb.addEventListener("updateend", this.handleUpdateEnd);
        sb.addEventListener("error", () => this.fail("SourceBuffer 追加失败"));
        this.sourceBuffer = sb;
        this.pump();
      } catch (err) {
        this.fail(`SourceBuffer 初始化失败: ${String(err)}`);
      }
    };
    ms.addEventListener("sourceopen", onOpen, { once: true });
    try {
      this.video.src = this.objectUrl;
      this.video.load();
    } catch {}
  }

  private teardownMediaSource(): void {
    const sb = this.sourceBuffer;
    if (sb) {
      try {
        sb.removeEventListener("updateend", this.handleUpdateEnd);
      } catch {}
      this.sourceBuffer = null;
    }
    if (this.mediaSource) {
      try {
        if (this.mediaSource.readyState === "open") this.mediaSource.endOfStream();
      } catch {}
      this.mediaSource = null;
    }
    if (this.objectUrl) {
      try {
        URL.revokeObjectURL(this.objectUrl);
      } catch {}
      this.objectUrl = "";
    }
  }

  private handleUpdateEnd = (): void => {
    const now = Date.now();
    if (this.lastResetAt > 0 && now - this.lastResetAt > RESET_BUDGET_WINDOW_MS) {
      this.consecutiveResets = 0;
    }
    this.checkFirstFrame();
    this.syncPlayout();
    this.tryTrim();
    this.pump();
  };

  /**
   * Rebuilds the MSE pipeline while preserving the last init segment so the next
   * incoming fragment can restart playback without waiting for an encoder restart.
   */
  private resetPipeline(reason: string): void {
    if (this.disposed || !this.started) return;
    const now = Date.now();
    if (this.lastResetAt > 0 && now - this.lastResetAt > RESET_BUDGET_WINDOW_MS) {
      this.consecutiveResets = 0;
    }
    this.resetCount += 1;
    this.consecutiveResets += 1;
    this.lastResetAt = now;
    this.lastProgressAt = now;
    if (exceededResetBudget(this.consecutiveResets, this.maxConsecutiveResets)) {
      this.consecutiveResets = 0;
      this.fail(`播放管线连续重置，停止重试 (${reason})`);
      return;
    }
    this.queue = [];
    this.pendingInit = this.lastInit ? this.lastInit.slice() : null;
    this.createMediaSource();
  }

  /** Called for every 0x40 packet decoded from the gateway WS. */
  handlePacket(meta: LocAvatarMediaMeta, payload: Uint8Array): void {
    if (this.disposed || payload.byteLength === 0) return;
    if (meta.isInit) {
      // A new init segment means the encoder (re)started: replace moov and rebuild MSE.
      this.lastInit = payload.slice();
      this.pendingInit = this.lastInit;
      this.queue = [];
      if (typeof meta.epoch === "number") this.currentEpoch = meta.epoch;
      if (this.started) {
        this.createMediaSource();
      }
      return;
    }
    if (!this.started) return;
    if (typeof meta.epoch === "number") {
      if (this.currentEpoch === null) {
        this.currentEpoch = meta.epoch;
      } else if (meta.epoch !== this.currentEpoch) {
        // New encoder epoch: rebuild the pipeline and resume from the last init segment.
        this.currentEpoch = meta.epoch;
        this.resetPipeline("epoch");
        if (!this.pendingInit) return;
      }
    }
    if (this.pendingInit) {
      // Queue the init segment first so MSE sees a clean moov before the fragments.
      const init = this.pendingInit;
      this.pendingInit = null;
      this.queue = [init, payload.slice()];
    } else {
      this.queue.push(payload.slice());
    }
    // Backpressure guard: instead of silently discarding the backlog forever, reset the
    // pipeline and keep the freshest fragment (GOP-aligned moof) with the init segment.
    if (shouldResetOnOverflow(this.queue.length, this.maxQueueChunks)) {
      const latest = this.queue[this.queue.length - 1];
      this.droppedChunks += Math.max(0, this.queue.length - 1);
      this.queue = [];
      this.resetPipeline("overflow");
      if (latest && this.lastInit) {
        this.pendingInit = null;
        this.queue = [this.lastInit.slice(), latest];
      }
    }
    this.pump();
  }

  private pump(): void {
    const sb = this.sourceBuffer;
    const ms = this.mediaSource;
    if (!sb || !ms || ms.readyState !== "open" || sb.updating) return;
    if (this.queue.length === 0) return;
    const chunk = this.queue.shift()!;
    try {
      sb.appendBuffer(chunk);
      this.appendedChunks += 1;
      this.lastAppendTs = Date.now();
    } catch (err) {
      const name = err instanceof DOMException ? err.name : "";
      if (name === "QuotaExceededError") {
        this.forceTrim();
        this.queue.unshift(chunk);
      } else if (name !== "InvalidStateError") {
        this.resetPipeline("append_failed");
      }
    }
  }

  private checkFirstFrame(): void {
    if (this.firstFrameFired) return;
    if (this.video.readyState < 2 || this.video.videoWidth === 0) return;
    this.firstFrameFired = true;
    this.firstFrameAt = Date.now();
    this.lastProgressAt = Date.now();
    try {
      void this.video.play().catch(() => {});
    } catch {}
    this.onFirstFrame?.();
  }

  private syncPlayout(): void {
    if (this.disposed) return;
    const video = this.video;
    const now = Date.now();
    if (video.readyState >= 2) {
      this.lastProgressAt = now;
      if (Math.abs(video.currentTime - this.lastObservedTime) > 0.01) {
        this.lastObservedTime = video.currentTime;
      }
    } else if (
      this.appendedChunks > 0 &&
      now - this.lastProgressAt > 2000 &&
      now - this.lastResetAt > 4000
    ) {
      // Stalled decoder / append pipeline: recover by rebuilding MSE.
      this.resetPipeline("stalled");
      return;
    }
    const buffered = video.buffered;
    if (buffered.length === 0) return;
    const end = buffered.end(buffered.length - 1);
    const start = buffered.start(0);
    // Jump over gaps left behind by trimmed buffers.
    if (video.currentTime < start - 0.05) {
      try {
        video.currentTime = start;
        this.lastSeekAt = now;
      } catch {}
    }
    const latency = end - video.currentTime;
    const seekTarget = decideSeekTarget({
      latencySec: latency,
      bufferedStart: start,
      bufferedEnd: end,
      targetLatencySec: this.targetLatencySec,
      seekMarginSec: this.seekMarginSec,
      minSeekIntervalMs: this.minSeekIntervalMs,
      lastSeekAt: this.lastSeekAt,
      now,
    });
    if (seekTarget !== null) {
      try {
        video.currentTime = seekTarget;
        this.seekCount += 1;
        this.lastSeekAt = now;
      } catch {}
    }
    if (video.paused && end - video.currentTime > 0.05 && !this.autoplayBlocked) {
      void video.play().catch(() => {});
    }
  }

  private tryTrim(): void {
    const sb = this.sourceBuffer;
    if (!sb || sb.updating) return;
    const buffered = this.video.buffered;
    if (buffered.length === 0) return;
    const start = buffered.start(0);
    const keepFrom = this.video.currentTime - this.maxBufferSec;
    if (keepFrom > start + 0.5) {
      try {
        sb.remove(start, keepFrom);
      } catch {}
    }
  }

  private forceTrim(): void {
    const sb = this.sourceBuffer;
    if (!sb || sb.updating) return;
    const buffered = this.video.buffered;
    if (buffered.length === 0) return;
    try {
      sb.remove(buffered.start(0), Math.max(buffered.start(0), this.video.currentTime - 0.5));
    } catch {}
  }

  private fail(message: string): void {
    this.onError?.(message);
  }

  getStats(): LocAvatarPlayerStats {
    const buffered = this.video.buffered;
    const bufferedSec = buffered.length > 0 ? buffered.end(buffered.length - 1) - buffered.start(0) : 0;
    const end = buffered.length > 0 ? buffered.end(buffered.length - 1) : 0;
    return {
      firstFrameAt: this.firstFrameAt,
      bufferedSec,
      latencySec: Math.max(0, end - this.video.currentTime),
      appendedChunks: this.appendedChunks,
      droppedChunks: this.droppedChunks,
      queueDepth: this.queue.length,
      seekCount: this.seekCount,
      resetCount: this.resetCount,
      autoplayBlocked: this.autoplayBlocked,
    };
  }

  stop(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.started = false;
    if (this.syncTimer !== null) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
    try {
      if (this.errorListener) this.video.removeEventListener("error", this.errorListener);
      if (this.stalledListener) this.video.removeEventListener("stalled", this.stalledListener);
    } catch {}
    this.errorListener = null;
    this.stalledListener = null;
    this.queue = [];
    this.pendingInit = null;
    this.lastInit = null;
    this.teardownMediaSource();
    try {
      this.video.pause();
      this.video.removeAttribute("src");
      this.video.load();
    } catch {}
  }
}
