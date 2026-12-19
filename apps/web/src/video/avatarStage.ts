import type { AvatarIdleLoopMeta, AvatarPasteBox, AvatarVideoChunkMeta } from "@momo/protocol";
import type { AudioClockState } from "../audio/audioEngine";

export type IdleDisplayMode = "seamless" | "static" | "video";

export interface StageVisualState {
  speakingVideoVisible: boolean;
  speakingRunId: string | null;
  firstSpeakingFrameTs: number | null;
  lastSpeakingFrameTs: number | null;
  speakingFrameCount: number;
  visualStopTs: number | null;
  idleLoopLoaded: boolean;
}

interface DecodedVideoChunk {
  meta: AvatarVideoChunkMeta;
  bitmaps: ImageBitmap[];
}

interface CoverRect {
  dx: number;
  dy: number;
  dw: number;
  dh: number;
}

export class AvatarStageRenderer {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private rafId: number | null = null;
  private fallbackImg: HTMLImageElement | null = null;
  private idleVideoEl: HTMLVideoElement | null = null;
  private idleVideoReady = false;
  private idleMode: IdleDisplayMode = "seamless";
  private idleFrames: ImageBitmap[] = [];
  private idleMeta: AvatarIdleLoopMeta | null = null;
  private activeChunks = new Map<string, DecodedVideoChunk>();
  private clock: AudioClockState = {
    playing: false,
    videoKey: null,
    progress: 0,
    rms: 0,
    queuedMs: 0,
  };
  private smoothRms = 0;
  private speakingBlend = 0; // 0 = idle, 1 = speaking (smooth crossfade)
  private lastSpeakingFrame: CanvasImageSource | null = null;
  private lastSpeakingRunId: string | null = null;
  private lastSpeakingPasteBox: AvatarPasteBox | null = null;
  private freezeCanvas: HTMLCanvasElement | null = null;
  private freezeCtx: CanvasRenderingContext2D | null = null;
  private startTime = performance.now();
  private idleStartTime = performance.now();

  // Offscreen canvases for zero-GC 60fps 1:1 feathered patch compositing (sized dynamically to source frame!)
  private patchCanvas: HTMLCanvasElement | null = null;
  private patchCtx: CanvasRenderingContext2D | null = null;
  private maskCanvas: HTMLCanvasElement | null = null;
  private maskKey = "";
  private audioGlowEnabled = false;
  private lastDecodedPatchSource: CanvasImageSource | null = null;
  private lastRenderedPasteBox: AvatarPasteBox | null = null;
  private lastBaseRect: CoverRect | null = null;
  private onVisualStateChange: ((state: StageVisualState) => void) | null = null;
  private reportedSpeakingVisible = false;
  private reportedSpeakingRunId: string | null = null;
  private activeVisualRunId: string | null = null;
  private activeVisualFirstFrameTs: number | null = null;
  private activeVisualLastFrameTs: number | null = null;
  private activeVisualFrameCount = 0;
  private lastVisualStopTs: number | null = null;
  private lastRealVideoFramePerfNow = 0;
  private avatarEpoch = 0;
  private fallbackImgEpoch = 0;
  private static readonly SPEAKING_HOLD_GRACE_MS = 180;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) throw new Error("Canvas 2D context unavailable");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    this.ctx = ctx;
  }

  setVisualStateListener(cb: ((state: StageVisualState) => void) | null): void {
    this.onVisualStateChange = cb;
  }

  private emitVisualState(speakingVisible: boolean, runId: string | null): void {
    if (!this.onVisualStateChange) return;
    this.onVisualStateChange({
      speakingVideoVisible: speakingVisible,
      speakingRunId: runId,
      firstSpeakingFrameTs: this.activeVisualFirstFrameTs,
      lastSpeakingFrameTs: this.activeVisualLastFrameTs,
      speakingFrameCount: this.activeVisualFrameCount,
      visualStopTs: this.lastVisualStopTs,
      idleLoopLoaded: this.idleFrames.length > 1 && Boolean(this.idleMeta && !this.idleMeta.backend.includes("mock")),
    });
  }

  get currentAvatarEpoch(): number {
    return this.avatarEpoch;
  }

  clearForAvatarSwitch(): void {
    this.avatarEpoch += 1;
    for (const old of this.idleFrames) old.close();
    this.idleFrames = [];
    this.idleMeta = null;
    for (const entry of this.activeChunks.values()) {
      for (const bmp of entry.bitmaps) bmp.close();
    }
    this.activeChunks.clear();
    this.lastSpeakingFrame = null;
    this.lastSpeakingRunId = null;
    this.lastSpeakingPasteBox = null;
    this.speakingBlend = 0;
    this.lastRealVideoFramePerfNow = 0;
    this.lastDecodedPatchSource = null;
    this.lastRenderedPasteBox = null;
    if (this.reportedSpeakingVisible) {
      this.reportedSpeakingVisible = false;
      this.reportedSpeakingRunId = null;
      this.lastVisualStopTs = Date.now();
    }
    this.emitVisualState(false, null);
  }

  setAudioGlowEnabled(enabled: boolean): void {
    this.audioGlowEnabled = enabled;
  }

  captureDebugComparison(): {
    patchSize: { width: number; height: number } | null;
    pasteBox: AvatarPasteBox | null;
    patchDataUrl: string | null;
    canvasRoiDataUrl: string | null;
  } {
    let patchDataUrl: string | null = null;
    let patchSize: { width: number; height: number } | null = null;
    if (this.lastDecodedPatchSource) {
      const { sw, sh } = this.getSourceSize(this.lastDecodedPatchSource);
      if (sw > 0 && sh > 0) {
        patchSize = { width: sw, height: sh };
        const tmp = document.createElement("canvas");
        tmp.width = sw;
        tmp.height = sh;
        const tctx = tmp.getContext("2d");
        if (tctx) {
          tctx.drawImage(this.lastDecodedPatchSource, 0, 0, sw, sh);
          patchDataUrl = tmp.toDataURL("image/png");
        }
      }
    }
    let canvasRoiDataUrl: string | null = null;
    if (this.lastRenderedPasteBox && this.lastBaseRect) {
      const b = this.lastRenderedPasteBox;
      const r = this.lastBaseRect;
      const px = Math.max(0, Math.round(r.dx + b.x * r.dw));
      const py = Math.max(0, Math.round(r.dy + b.y * r.dh));
      const pw = Math.max(1, Math.round(b.w * r.dw));
      const ph = Math.max(1, Math.round(b.h * r.dh));
      const roi = document.createElement("canvas");
      roi.width = pw;
      roi.height = ph;
      const rctx = roi.getContext("2d");
      if (rctx) {
        rctx.drawImage(this.canvas, px, py, pw, ph, 0, 0, pw, ph);
        canvasRoiDataUrl = roi.toDataURL("image/png");
      }
    }
    return {
      patchSize,
      pasteBox: this.lastRenderedPasteBox,
      patchDataUrl,
      canvasRoiDataUrl,
    };
  }

  setIdleMode(mode: IdleDisplayMode): void {
    this.idleMode = mode;
    if (this.idleVideoEl) {
      if (mode === "video" && this.idleVideoReady) {
        this.idleVideoEl.play().catch(() => {});
      } else {
        this.idleVideoEl.pause();
      }
    }
  }

  setFallbackImageUrl(url: string): void {
    const myEpoch = ++this.fallbackImgEpoch;
    const isExternalHttp = /^https?:\/\//i.test(url);
    const img = new Image();
    if (!isExternalHttp) {
      img.crossOrigin = "anonymous";
    }
    img.onload = () => {
      // Discard stale image load if a newer portrait was selected while this one was loading!
      if (myEpoch !== this.fallbackImgEpoch) return;
      this.fallbackImg = img;
    };
    img.src = url;
  }

  setIdleVideoUrl(url: string | null): void {
    if (this.idleVideoEl) {
      this.idleVideoEl.pause();
      this.idleVideoEl.src = "";
      this.idleVideoEl = null;
      this.idleVideoReady = false;
    }
    if (!url) return;
    const vid = document.createElement("video");
    vid.crossOrigin = "anonymous";
    vid.loop = true;
    vid.muted = true;
    vid.playsInline = true;
    vid.preload = "auto";
    vid.oncanplay = () => {
      this.idleVideoReady = true;
      if (this.idleMode === "video") {
        vid.play().catch(() => {});
      }
    };
    vid.src = url;
    vid.load();
    this.idleVideoEl = vid;
  }

  async setIdleLoop(meta: AvatarIdleLoopMeta, rawFrames: Uint8Array[]): Promise<boolean> {
    const myEpoch = this.avatarEpoch;
    const decoded = await Promise.all(
      rawFrames.map((f) => {
        const copy = new Uint8Array(f.byteLength);
        copy.set(f);
        return createImageBitmap(new Blob([copy], { type: meta.mime }));
      })
    );
    // Reject stale async decode if the user switched portraits while decoding was in flight!
    if (myEpoch !== this.avatarEpoch) {
      for (const bmp of decoded) bmp.close();
      return false;
    }
    for (const old of this.idleFrames) old.close();
    this.idleFrames = decoded;
    this.idleMeta = meta;
    this.emitVisualState(this.reportedSpeakingVisible, this.reportedSpeakingRunId);
    return true;
  }

  async addVideoChunk(
    key: string,
    meta: AvatarVideoChunkMeta,
    rawFrames: Uint8Array[]
  ): Promise<boolean> {
    const myEpoch = this.avatarEpoch;
    const bitmaps = await Promise.all(
      rawFrames.map((f) => {
        const copy = new Uint8Array(f.byteLength);
        copy.set(f);
        return createImageBitmap(new Blob([copy], { type: meta.mime }));
      })
    );
    // Reject stale async decode if the user switched portraits while decoding was in flight!
    if (myEpoch !== this.avatarEpoch) {
      for (const bmp of bitmaps) bmp.close();
      return false;
    }
    this.activeChunks.set(key, { meta, bitmaps });
    return true;
  }

  private captureLastSpeakingToFreeze(): void {
    if (!this.lastSpeakingFrame || this.speakingBlend <= 0.04) return;
    if (this.lastSpeakingFrame === this.freezeCanvas) return;
    const { sw, sh } = this.getSourceSize(this.lastSpeakingFrame);
    const fw = sw > 0 ? sw : 448;
    const fh = sh > 0 ? sh : 448;
    if (!this.freezeCanvas) {
      this.freezeCanvas = document.createElement("canvas");
      this.freezeCanvas.width = fw;
      this.freezeCanvas.height = fh;
      this.freezeCtx = this.freezeCanvas.getContext("2d");
    } else if (this.freezeCanvas.width !== fw || this.freezeCanvas.height !== fh) {
      this.freezeCanvas.width = fw;
      this.freezeCanvas.height = fh;
      this.freezeCtx = this.freezeCanvas.getContext("2d");
    }
    if (!this.freezeCtx || !this.freezeCanvas) return;
    try {
      this.freezeCtx.clearRect(0, 0, fw, fh);
      // 1:1 native pixel copy — zero intermediate scaling blur
      this.freezeCtx.drawImage(this.lastSpeakingFrame, 0, 0);
      this.lastSpeakingFrame = this.freezeCanvas;
      this.lastSpeakingRunId = "__freeze__";
      // Gently realign idle loop toward frame 0 (neutral pose closest to base portrait)
      this.idleStartTime = performance.now();
    } catch {
      this.lastSpeakingFrame = null;
      this.lastSpeakingRunId = null;
      this.lastSpeakingPasteBox = null;
    }
  }

  releaseVideoChunk(key: string | null): void {
    if (!key) return;
    const entry = this.activeChunks.get(key);
    if (entry) {
      if (this.lastSpeakingRunId === entry.meta.runId) {
        this.captureLastSpeakingToFreeze();
      }
      for (const bmp of entry.bitmaps) bmp.close();
      this.activeChunks.delete(key);
    }
  }

  clearRunChunks(runId: string): void {
    if (!runId) {
      this.clearAllChunks();
      return;
    }
    // Preserve last visible speaking frame in freezeCanvas so barge-in eases out smoothly
    // instead of hard-snapping in 1 frame to an unrelated idle expression!
    if (this.lastSpeakingRunId === runId) {
      this.captureLastSpeakingToFreeze();
      this.lastRealVideoFramePerfNow = 0;
      if (this.reportedSpeakingVisible && this.reportedSpeakingRunId === runId) {
        this.reportedSpeakingVisible = false;
        this.reportedSpeakingRunId = null;
        this.lastVisualStopTs = Date.now();
        this.emitVisualState(false, runId);
      }
    }
    for (const [key, entry] of this.activeChunks.entries()) {
      if (entry.meta.runId === runId) {
        for (const bmp of entry.bitmaps) bmp.close();
        this.activeChunks.delete(key);
      }
    }
  }

  clearAllChunks(): void {
    this.captureLastSpeakingToFreeze();
    this.lastRealVideoFramePerfNow = 0;
    if (this.reportedSpeakingVisible) {
      const stoppedRun = this.reportedSpeakingRunId;
      this.reportedSpeakingVisible = false;
      this.reportedSpeakingRunId = null;
      this.lastVisualStopTs = Date.now();
      this.emitVisualState(false, stoppedRun);
    }
    for (const entry of this.activeChunks.values()) {
      for (const bmp of entry.bitmaps) bmp.close();
    }
    this.activeChunks.clear();
  }

  updateClock(clock: AudioClockState): void {
    this.clock = clock;
  }

  start(): void {
    if (this.rafId !== null) return;
    const tick = (now: number) => {
      this.draw(now);
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  stop(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.setIdleVideoUrl(null);
    this.clearAllChunks();
    for (const old of this.idleFrames) old.close();
    this.idleFrames = [];
  }

  private getSourceSize(source: CanvasImageSource): { sw: number; sh: number } {
    const sw =
      source instanceof HTMLImageElement
        ? source.naturalWidth
        : source instanceof HTMLVideoElement
        ? source.videoWidth
        : (source as ImageBitmap).width;
    const sh =
      source instanceof HTMLImageElement
        ? source.naturalHeight
        : source instanceof HTMLVideoElement
        ? source.videoHeight
        : (source as ImageBitmap).height;
    return { sw, sh };
  }

  private computeCoverRect(source: CanvasImageSource, scaleMul: number, offsetY: number): CoverRect | null {
    const { width, height } = this.canvas;
    const { sw, sh } = this.getSourceSize(source);
    if (!sw || !sh) return null;
    const coverScale = Math.max(width / sw, height / sh) * scaleMul;
    const dw = sw * coverScale;
    const dh = sh * coverScale;
    const dx = (width - dw) / 2;
    const dy = (height - dh) / 2 + offsetY;
    return { dx, dy, dw, dh };
  }

  private drawCover(
    source: CanvasImageSource,
    scaleMul: number,
    offsetY: number,
    alpha: number
  ): CoverRect | null {
    const rect = this.computeCoverRect(source, scaleMul, offsetY);
    if (!rect || alpha <= 0.005) return rect;
    this.ctx.save();
    this.ctx.globalAlpha = Math.min(1, Math.max(0, alpha));
    this.ctx.drawImage(source, rect.dx, rect.dy, rect.dw, rect.dh);
    this.ctx.restore();
    return rect;
  }

  private ensureFeatherMask(box: AvatarPasteBox, width: number, height: number): HTMLCanvasElement {
    const fl = box.featherLeft ?? 0.16;
    const fr = box.featherRight ?? 0.16;
    const ft = box.featherTop ?? (box.y <= 0.01 ? 0 : 0.15);
    const fb = box.featherBottom ?? 0.24;
    const key = `${width}x${height}:${fl.toFixed(3)}:${fr.toFixed(3)}:${ft.toFixed(3)}:${fb.toFixed(3)}`;
    if (this.maskCanvas && this.maskKey === key) {
      return this.maskCanvas;
    }

    const mask = this.maskCanvas || document.createElement("canvas");
    mask.width = width;
    mask.height = height;
    const mctx = mask.getContext("2d");
    if (!mctx) return mask;

    const imgData = mctx.createImageData(width, height);
    const data = imgData.data;

    const smooth = (edge: number, dist: number): number => {
      if (edge <= 0.0005) return 1;
      const t = Math.min(1, Math.max(0, dist / edge));
      return t * t * (3 - 2 * t);
    };

    const denomY = Math.max(1, height - 1);
    const denomX = Math.max(1, width - 1);
    for (let py = 0; py < height; py++) {
      const v = py / denomY;
      const aT = smooth(ft, v);
      const aB = smooth(fb, 1 - v);
      const lower = Math.min(1, Math.max(0, (v - 0.62) / 0.38));
      const shoulderLimit = 0.78 - 0.26 * lower;

      for (let px = 0; px < width; px++) {
        const u = px / denomX;
        const aL = smooth(fl, u);
        const aR = smooth(fr, 1 - u);
        const dx = Math.abs(u - 0.5) * 2;
        const cornerRaw = Math.min(1, Math.max(0, 1 - Math.max(0, (dx - shoulderLimit) / 0.28)));
        const corner = cornerRaw * cornerRaw * (3 - 2 * cornerRaw);
        const alpha = aL * aR * aT * aB * corner;

        const idx = (py * width + px) * 4;
        data[idx] = 255;
        data[idx + 1] = 255;
        data[idx + 2] = 255;
        data[idx + 3] = Math.round(alpha * 255);
      }
    }

    mctx.putImageData(imgData, 0, 0);
    this.maskCanvas = mask;
    this.maskKey = key;
    return mask;
  }

  private drawFeatheredPatch(
    source: CanvasImageSource,
    box: AvatarPasteBox,
    baseRect: CoverRect,
    alpha: number
  ): void {
    if (alpha <= 0.005) return;
    const { sw, sh } = this.getSourceSize(source);
    const pwSrc = sw > 0 ? sw : 448;
    const phSrc = sh > 0 ? sh : 448;
    if (!this.patchCanvas) {
      this.patchCanvas = document.createElement("canvas");
      this.patchCanvas.width = pwSrc;
      this.patchCanvas.height = phSrc;
      this.patchCtx = this.patchCanvas.getContext("2d");
      if (this.patchCtx) {
        this.patchCtx.imageSmoothingEnabled = true;
        this.patchCtx.imageSmoothingQuality = "high";
      }
    } else if (this.patchCanvas.width !== pwSrc || this.patchCanvas.height !== phSrc) {
      this.patchCanvas.width = pwSrc;
      this.patchCanvas.height = phSrc;
      this.patchCtx = this.patchCanvas.getContext("2d");
      if (this.patchCtx) {
        this.patchCtx.imageSmoothingEnabled = true;
        this.patchCtx.imageSmoothingQuality = "high";
      }
    }
    const pctx = this.patchCtx;
    if (!pctx || !this.patchCanvas) return;

    this.lastDecodedPatchSource = source;
    this.lastRenderedPasteBox = box;
    this.lastBaseRect = baseRect;

    const mask = this.ensureFeatherMask(box, pwSrc, phSrc);
    pctx.save();
    pctx.globalCompositeOperation = "copy";
    // Native 1:1 pixel blit into patchCanvas (eliminates 448->512->468 double resampling blur!)
    pctx.drawImage(source, 0, 0);
    pctx.globalCompositeOperation = "destination-in";
    pctx.drawImage(mask, 0, 0);
    pctx.restore();

    const px = baseRect.dx + box.x * baseRect.dw;
    const py = baseRect.dy + box.y * baseRect.dh;
    const pw = box.w * baseRect.dw;
    const ph = box.h * baseRect.dh;

    this.ctx.save();
    this.ctx.globalAlpha = Math.min(1, Math.max(0, alpha));
    this.ctx.drawImage(this.patchCanvas, px, py, pw, ph);
    this.ctx.restore();
  }

  private resolveGpuIdleFrame(now: number): { frame: ImageBitmap | null; pasteBox: AvatarPasteBox | null } {
    if (
      this.idleMode !== "seamless" ||
      this.idleFrames.length <= 1 ||
      !this.idleMeta ||
      this.idleMeta.backend.includes("mock")
    ) {
      return { frame: null, pasteBox: null };
    }
    const fps = this.idleMeta.fps || 25;
    const elapsedFrames = Math.floor(((now - this.idleStartTime) / 1000) * fps);
    const len = this.idleFrames.length;
    const idx = this.idleMeta.pingPong
      ? (() => {
          const cycle = Math.max(1, len * 2 - 2);
          const pos = elapsedFrames % cycle;
          return pos < len ? pos : cycle - pos;
        })()
      : elapsedFrames % len;
    return { frame: this.idleFrames[idx], pasteBox: this.idleMeta.pasteBox ?? null };
  }

  private draw(now: number): void {
    const { width, height } = this.canvas;
    const ctx = this.ctx;
    ctx.fillStyle = "#090b10";
    ctx.fillRect(0, 0, width, height);

    const targetRms = this.clock.playing ? this.clock.rms : 0;
    this.smoothRms = this.smoothRms * 0.72 + targetRms * 0.28;

    let speakingSource: CanvasImageSource | null = null;
    let speakingPasteBox: AvatarPasteBox | null = null;
    let speakingIsRealVideo = false;
    let speakingRunIdNow: string | null = null;
    let isMockChunk = false;

    if (this.clock.playing && this.clock.videoKey) {
      const chunk = this.activeChunks.get(this.clock.videoKey);
      if (chunk && chunk.bitmaps.length > 0) {
        isMockChunk = chunk.meta.backend.includes("mock");
        if (chunk.bitmaps.length > 1 && !isMockChunk) {
          const idx = Math.min(
            chunk.bitmaps.length - 1,
            Math.floor(this.clock.progress * chunk.bitmaps.length)
          );
          speakingSource = chunk.bitmaps[idx];
          speakingPasteBox = chunk.meta.pasteBox ?? null;
          speakingIsRealVideo = true;
          speakingRunIdNow = chunk.meta.runId;
          this.lastSpeakingFrame = speakingSource;
          this.lastSpeakingRunId = chunk.meta.runId;
          this.lastSpeakingPasteBox = speakingPasteBox;
        }
      }
    }

    if (speakingIsRealVideo && speakingRunIdNow) {
      const wallNow = Date.now();
      this.lastRealVideoFramePerfNow = now;
      if (this.activeVisualRunId !== speakingRunIdNow) {
        this.activeVisualRunId = speakingRunIdNow;
        this.activeVisualFirstFrameTs = wallNow;
        this.activeVisualFrameCount = 1;
      } else {
        this.activeVisualFrameCount += 1;
      }
      this.activeVisualLastFrameTs = wallNow;
      if (!this.reportedSpeakingVisible || this.reportedSpeakingRunId !== speakingRunIdNow) {
        this.reportedSpeakingVisible = true;
        this.reportedSpeakingRunId = speakingRunIdNow;
        this.emitVisualState(true, speakingRunIdNow);
      }
    }

    // Inter-chunk handoff grace hold: when audio is still playing the same run (or within 180ms of
    // the previous real frame while a chunk is handing off), hold speakingBlend = 1.0 solidly on the
    // frozen last frame so there is ZERO face alpha dip and ZERO stage-badge flicker between 960ms slices!
    const sameRunStillPlaying =
      this.clock.playing &&
      Boolean(this.reportedSpeakingRunId) &&
      (!this.clock.runId || this.clock.runId === this.reportedSpeakingRunId);
    const inHandoffGrace =
      !speakingIsRealVideo &&
      this.reportedSpeakingVisible &&
      this.lastRealVideoFramePerfNow > 0 &&
      (sameRunStillPlaying || now - this.lastRealVideoFramePerfNow < AvatarStageRenderer.SPEAKING_HOLD_GRACE_MS);

    if (!speakingIsRealVideo && !inHandoffGrace && this.reportedSpeakingVisible) {
      const endedRun = this.reportedSpeakingRunId;
      this.reportedSpeakingVisible = false;
      this.reportedSpeakingRunId = null;
      this.lastRealVideoFramePerfNow = 0;
      this.lastVisualStopTs = Date.now();
      this.emitVisualState(false, endedRun);
    }

    // Smooth crossfade: crisp ~100ms fade-in when starting to speak, gentle ~190ms ease-out on stop/barge-in,
    // rock-steady 1.0 during chunk handoff!
    const targetBlend = speakingIsRealVideo || inHandoffGrace ? 1 : 0;
    const blendRate = targetBlend === 1 ? 0.3 : 0.16;
    this.speakingBlend += (targetBlend - this.speakingBlend) * blendRate;
    if (Math.abs(targetBlend - this.speakingBlend) < 0.01) {
      this.speakingBlend = targetBlend;
      if (targetBlend === 0 && this.lastSpeakingRunId === "__freeze__") {
        this.lastSpeakingFrame = null;
        this.lastSpeakingRunId = null;
        this.lastSpeakingPasteBox = null;
      }
    }

    const activeSpeakFrame = speakingSource || (this.speakingBlend > 0.02 ? this.lastSpeakingFrame : null);
    const activeSpeakBox = speakingSource ? speakingPasteBox : this.lastSpeakingPasteBox;
    const gpuIdle = this.resolveGpuIdleFrame(now);
    const useVideoIdle =
      this.idleMode === "video" &&
      this.idleVideoEl !== null &&
      this.idleVideoReady &&
      this.idleVideoEl.videoWidth > 0;

    if (useVideoIdle && this.idleVideoEl) {
      // Optional HappyWan 720p idle video mode: crossfade smoothly to original portrait + pasteBox when speaking
      this.drawCover(this.idleVideoEl, 1, 0, 1);
      if (activeSpeakFrame && this.speakingBlend > 0.01) {
        if (activeSpeakBox && this.fallbackImg) {
          const baseRect = this.drawCover(this.fallbackImg, 1, 0, this.speakingBlend);
          if (baseRect) {
            this.drawFeatheredPatch(activeSpeakFrame, activeSpeakBox, baseRect, this.speakingBlend);
          }
        } else {
          this.drawCover(activeSpeakFrame, 1, 0, this.speakingBlend);
        }
      }
    } else {
      // Default "seamless" or "static" mode: keep original HD portrait locked at exact 1:1 framing
      let baseRect: CoverRect | null = null;
      if (this.fallbackImg) {
        baseRect = this.drawCover(this.fallbackImg, 1, 0, 1);
      }

      // 1. Optional GPU-baked natural blink/breath idle patch (same framing/pasteBox as speaking -> zero jump!)
      if (gpuIdle.frame) {
        if (gpuIdle.pasteBox && baseRect) {
          this.drawFeatheredPatch(gpuIdle.frame, gpuIdle.pasteBox, baseRect, 1);
        } else if (!activeSpeakBox) {
          this.drawCover(gpuIdle.frame, 1, 0, 1);
        }
      }

      // 2. Live speaking head/mouth patch composited directly onto original portrait
      if (activeSpeakFrame && this.speakingBlend > 0.01) {
        if (activeSpeakBox && baseRect) {
          this.drawFeatheredPatch(activeSpeakFrame, activeSpeakBox, baseRect, this.speakingBlend);
        } else {
          this.drawCover(activeSpeakFrame, 1, 0, this.speakingBlend);
        }
      }
    }

    // Subtle studio vignette for depth
    const vig = ctx.createRadialGradient(
      width * 0.5,
      height * 0.45,
      width * 0.36,
      width * 0.5,
      height * 0.5,
      width * 0.72
    );
    vig.addColorStop(0, "rgba(0,0,0,0)");
    vig.addColorStop(1, "rgba(6,8,13,0.42)");
    ctx.fillStyle = vig;
    ctx.fillRect(0, 0, width, height);

    // Optional speaking aura glow (disabled by default so studio desk/mic stays 100% flicker-free)
    if (this.audioGlowEnabled && this.smoothRms > 0.012) {
      const intensity = Math.min(1, this.smoothRms * 4.2);
      const grad = ctx.createRadialGradient(
        width / 2,
        height * 0.96,
        16,
        width / 2,
        height * 0.96,
        width * 0.52
      );
      grad.addColorStop(
        0,
        isMockChunk
          ? `rgba(251, 191, 36, ${0.28 * intensity})`
          : `rgba(110, 231, 183, ${0.34 * intensity})`
      );
      grad.addColorStop(1, "rgba(0, 0, 0, 0)");
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, width, height);
    }
  }
}
