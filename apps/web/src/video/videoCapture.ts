import { BIN_TAG, type VideoSource } from "@momo/protocol";

export interface NegotiatedVideoConfig {
  codec: string;
  fps: number;
  bitrate_kbps: number;
  keyframe_interval_ms: number;
  max_long_side: number;
}

export interface VideoPacketMeta {
  keyFrame: boolean;
  sceneVersion: number;
  changed: boolean;
  refreshBurst: boolean;
  frameHash: string;
  captureSamples16k: number;
  changedPixels: number;
  meanDiff: number;
}

/**
 * Captures Screen (getDisplayMedia) or Camera (getUserMedia), encodes VP8 via WebCodecs,
 * detects visual scene changes on a lightweight 32x18 luma grid, and packs MOSS-Live tagged-v1 10-byte frames:
 *   [tag (1B: 0x05 camera | 0x06 screen)] [captureSamples (uint64 LE, 8B)] [flags (1B: bit0=keyFrame)] [VP8 bytes]
 */
export class VideoStreamCapture {
  private stream: MediaStream | null = null;
  private videoEl: HTMLVideoElement | null = null;
  private encoder: VideoEncoder | null = null;
  private timer: number | null = null;
  private frameIndex = 0;
  private lastKeyFrameTs = 0;
  private forceNextKeyFrame = false;
  private sceneVersion = 0;
  private lastFrameHash = "00000000";
  private changeRefreshRemaining = 0;
  private lastChangeRefreshTs = 0;
  private prevLuma: Uint8Array | null = null;
  private encodeFrameNow: (() => void) | null = null;
  private source: VideoSource;
  private getCaptureSamples: () => number;
  private isSpeechActive?: () => boolean;
  private onPacket: (packet: Uint8Array, meta: VideoPacketMeta) => void;
  private onEnded?: () => void;

  constructor(opts: {
    source: VideoSource;
    getCaptureSamples: () => number;
    isSpeechActive?: () => boolean;
    onPacket: (packet: Uint8Array, meta: VideoPacketMeta) => void;
    onEnded?: () => void;
  }) {
    this.source = opts.source;
    this.getCaptureSamples = opts.getCaptureSamples;
    this.isSpeechActive = opts.isSpeechActive;
    this.onPacket = opts.onPacket;
    this.onEnded = opts.onEnded;
  }

  async start(
    config: NegotiatedVideoConfig,
    previewEl?: HTMLVideoElement | null
  ): Promise<MediaStream> {
    if (typeof VideoEncoder === "undefined") {
      throw new Error("当前浏览器不支持 WebCodecs VideoEncoder，请使用最新版 Chrome / Edge");
    }

    const fps = Math.max(1, Math.min(config.fps || 10, 15));
    const maxLongSide = Math.min(config.max_long_side || 960, 1280);

    if (this.source === "screen") {
      this.stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: fps, max: fps } },
        audio: false,
      });
    } else {
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: maxLongSide },
          frameRate: { ideal: fps, max: fps },
          facingMode: "user",
        },
        audio: false,
      });
    }

    const track = this.stream.getVideoTracks()[0];
    track.onended = () => {
      this.stop();
      this.onEnded?.();
    };

    const videoEl = previewEl || document.createElement("video");
    videoEl.srcObject = this.stream;
    videoEl.muted = true;
    videoEl.playsInline = true;
    await videoEl.play();
    this.videoEl = videoEl;

    const rawW = videoEl.videoWidth || 640;
    const rawH = videoEl.videoHeight || 360;
    const scale = Math.min(1, maxLongSide / Math.max(rawW, rawH));
    // VP8 requires even dimensions
    const encW = Math.max(16, Math.floor((rawW * scale) / 2) * 2);
    const encH = Math.max(16, Math.floor((rawH * scale) / 2) * 2);

    const codecStr = config.codec === "vp9" ? "vp09.00.10.08" : "vp8";
    const frameMetaQueue: Array<{
      capSamples: bigint;
      sceneVersion: number;
      changed: boolean;
      refreshBurst: boolean;
      frameHash: string;
      changedPixels: number;
      meanDiff: number;
    }> = [];

    this.encoder = new VideoEncoder({
      output: (chunk) => {
        const payload = new Uint8Array(chunk.byteLength);
        chunk.copyTo(payload);
        const queued = frameMetaQueue.shift() ?? {
          capSamples: BigInt(this.getCaptureSamples()),
          sceneVersion: this.sceneVersion,
          changed: false,
          refreshBurst: false,
          frameHash: this.lastFrameHash,
          changedPixels: 0,
          meanDiff: 0,
        };
        const keyFrame = chunk.type === "key";
        const packet = new Uint8Array(10 + payload.byteLength);
        const view = new DataView(packet.buffer);
        packet[0] = this.source === "camera" ? BIN_TAG.VIDEO_CAMERA : BIN_TAG.VIDEO_SCREEN;
        view.setBigUint64(1, queued.capSamples, true);
        packet[9] = keyFrame ? 1 : 0;
        packet.set(payload, 10);
        this.onPacket(packet, {
          keyFrame,
          sceneVersion: queued.sceneVersion,
          changed: queued.changed,
          refreshBurst: queued.refreshBurst,
          frameHash: queued.frameHash,
          captureSamples16k: Number(queued.capSamples),
          changedPixels: queued.changedPixels,
          meanDiff: queued.meanDiff,
        });
      },
      error: (err) => {
        console.error("[VideoStreamCapture] encoder error:", err);
      },
    });

    this.encoder.configure({
      codec: codecStr,
      width: encW,
      height: encH,
      // Cap VP8 uplink bitrate <=650kbps so screen/camera share never saturates SSH/MOSS audio links
      bitrate: Math.min((config.bitrate_kbps || 550) * 1000, 650_000),
      framerate: fps,
      latencyMode: "realtime",
    });

    const intervalMs = Math.round(1000 / fps);
    const keyIntervalMs = Math.min(config.keyframe_interval_ms || 10000, 10000);
    this.frameIndex = 0;
    this.lastKeyFrameTs = 0;
    this.sceneVersion = 1;
    this.lastFrameHash = "00000000";
    this.changeRefreshRemaining = 0;
    this.lastChangeRefreshTs = 0;
    this.prevLuma = null;

    const offscreen = new OffscreenCanvas(encW, encH);
    const ctx2d = offscreen.getContext("2d");
    // 64x36 luma probe catches even a 1-digit math equation edit (e.g. 23x6 -> 31x6) in <0.1ms!
    const probeW = 64;
    const probeH = 36;
    const probeCanvas = new OffscreenCanvas(probeW, probeH);
    const probeCtx = probeCanvas.getContext("2d", { willReadFrequently: true });

    const analyzeVisualFrame = (): {
      changed: boolean;
      frameHash: string;
      changedPixels: number;
      meanDiff: number;
    } => {
      if (!probeCtx || !this.videoEl) {
        return { changed: false, frameHash: this.lastFrameHash, changedPixels: 0, meanDiff: 0 };
      }
      probeCtx.drawImage(this.videoEl, 0, 0, probeW, probeH);
      const img = probeCtx.getImageData(0, 0, probeW, probeH).data;
      const cur = new Uint8Array(probeW * probeH);
      let diffSum = 0;
      let changedPixels = 0;
      let strongChangedPixels = 0;
      let fnv = 0x811c9dc5;
      const diffThreshold = this.source === "screen" ? 12 : 18;
      for (let i = 0, p = 0; i < cur.length; i++, p += 4) {
        const y = (img[p] * 77 + img[p + 1] * 150 + img[p + 2] * 29) >> 8;
        cur[i] = y;
        // Quantize to 6-bit (>>2) so 1-LSB encoder/sensor jitter does not perturb the scene digest
        fnv ^= y >> 2;
        fnv = Math.imul(fnv, 0x01000193);
        if (this.prevLuma) {
          const d = Math.abs(y - this.prevLuma[i]);
          diffSum += d;
          if (d >= diffThreshold) changedPixels++;
          if (d >= 28) strongChangedPixels++;
        }
      }
      const frameHash = (fnv >>> 0).toString(16).padStart(8, "0");
      this.lastFrameHash = frameHash;
      if (!this.prevLuma) {
        this.prevLuma = cur;
        return { changed: false, frameHash, changedPixels: 0, meanDiff: 0 };
      }
      const meanDiff = Number((diffSum / cur.length).toFixed(2));
      const isChanged =
        this.source === "screen"
          ? meanDiff >= 0.7 || changedPixels >= 6 || strongChangedPixels >= 3
          : meanDiff >= 2.0 || changedPixels >= 24;
      if (isChanged) {
        this.prevLuma = cur;
        this.sceneVersion += 1;
      }
      return { changed: isChanged, frameHash, changedPixels, meanDiff };
    };

    const encodeCurrentFrame = (forceKey = false) => {
      if (!this.encoder || this.encoder.state !== "configured" || !this.videoEl || !ctx2d) return;
      if (!forceKey && this.encoder.encodeQueueSize > 3) return; // backpressure protection

      ctx2d.drawImage(this.videoEl, 0, 0, encW, encH);
      const { changed, frameHash, changedPixels, meanDiff } = analyzeVisualFrame();
      const now = performance.now();
      let refreshBurst = false;
      if (changed) {
        // Schedule 3 follow-up keyframes spaced >=320ms so MOSS's 300ms vision sampler
        // always captures the updated frame even if user starts speaking right after the edit!
        this.changeRefreshRemaining = 3;
        this.lastChangeRefreshTs = now;
        refreshBurst = true;
      } else if (this.changeRefreshRemaining > 0 && now - this.lastChangeRefreshTs >= 320) {
        this.changeRefreshRemaining -= 1;
        this.lastChangeRefreshTs = now;
        refreshBurst = true;
      }

      const speechPeriodicKey =
        Boolean(this.isSpeechActive?.()) && now - this.lastKeyFrameTs >= 420;
      // Enforce minimum keyframe cooldown on auto-change triggers (camera micro-motion otherwise fires 10 keyframes/sec!)
      // Explicit forceKey / post-speech flush and frame 0 always bypass cooldown immediately.
      const minAutoKeyMs = this.source === "camera" ? 400 : 250;
      const autoKeyAllowed = now - this.lastKeyFrameTs >= minAutoKeyMs;

      const needKey =
        forceKey ||
        this.forceNextKeyFrame ||
        this.frameIndex === 0 ||
        (autoKeyAllowed && (changed || refreshBurst || speechPeriodicKey)) ||
        now - this.lastKeyFrameTs >= keyIntervalMs;
      if (needKey) {
        this.lastKeyFrameTs = now;
        this.forceNextKeyFrame = false;
      }

      const vf = new VideoFrame(offscreen, {
        timestamp: Math.round(now * 1000),
      });
      frameMetaQueue.push({
        capSamples: BigInt(this.getCaptureSamples()),
        sceneVersion: this.sceneVersion,
        changed,
        refreshBurst,
        frameHash,
        changedPixels,
        meanDiff,
      });
      this.encoder.encode(vf, { keyFrame: needKey });
      vf.close();
      this.frameIndex++;
    };

    this.encodeFrameNow = () => encodeCurrentFrame(true);
    this.timer = window.setInterval(() => encodeCurrentFrame(false), intervalMs);

    return this.stream;
  }

  get currentSceneVersion(): number {
    return this.sceneVersion;
  }

  get currentFrameHash(): string {
    return this.lastFrameHash;
  }

  /** Immediately encode and emit a fresh keyframe (e.g. right after user finishes speaking). */
  forceKeyFrame(): void {
    this.forceNextKeyFrame = true;
    this.encodeFrameNow?.();
  }

  stop(): void {
    this.encodeFrameNow = null;
    this.forceNextKeyFrame = false;
    this.changeRefreshRemaining = 0;
    this.prevLuma = null;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.encoder) {
      try {
        if (this.encoder.state !== "closed") this.encoder.close();
      } catch {
        // ignore
      }
      this.encoder = null;
    }
    if (this.stream) {
      for (const t of this.stream.getTracks()) t.stop();
      this.stream = null;
    }
    if (this.videoEl) {
      this.videoEl.srcObject = null;
      this.videoEl = null;
    }
  }
}
