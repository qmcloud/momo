export type LocalRtmpPhase = "idle" | "starting" | "live" | "stopping" | "error";

export interface LocalRtmpStatus {
  phase: LocalRtmpPhase;
  maskedUrl?: string;
  encoder?: string;
  uptimeSec: number;
  bytesIn: number;
  videoBitrateKbps?: number;
  fps?: number;
  message?: string;
  lastError?: string;
}

export interface LocalRtmpPublishOptions {
  wsUrl: string;
  url?: string;
  server?: string;
  key?: string;
  useEnv?: boolean;
  width?: number;
  height?: number;
  fps?: number;
  videoBitrateKbps?: number;
  audioBitrateKbps?: number;
  showAiLabel?: boolean;
  aiLabelText?: string;
  getVideoSource: () => HTMLVideoElement | HTMLCanvasElement | null;
  getAudioStream: () => MediaStream | null;
  onStatus: (status: LocalRtmpStatus) => void;
}

/**
 * Browser-side 9:16 Broadcast Compositor -> Gateway WebSocket -> Local FFmpeg RTMP Publisher.
 * Works with BOTH Vidu Live (<video>) AND 4090 SoulX-FlashHead / Local Idle (<canvas>),
 * and burns in an optional Douyin-compliant "AI 合成内容 · 虚拟主播" watermark badge.
 */
export class LocalRtmpPublisher {
  private ws: WebSocket | null = null;
  private recorder: MediaRecorder | null = null;
  private offscreen: HTMLCanvasElement | null = null;
  private rafId: number | null = null;
  private timerId: number | null = null;
  private audioCtx: AudioContext | null = null;
  private running = false;
  private opts: LocalRtmpPublishOptions | null = null;

  get isRunning(): boolean {
    return this.running;
  }

  async start(opts: LocalRtmpPublishOptions): Promise<void> {
    if (this.running) {
      await this.stop();
    }
    this.opts = opts;
    this.running = true;

    const width = opts.width ?? 720;
    const height = opts.height ?? 1280;
    const fps = opts.fps ?? 30;
    const videoBitrateKbps = opts.videoBitrateKbps ?? 3500;
    const audioBitrateKbps = opts.audioBitrateKbps ?? 128;

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      this.running = false;
      throw new Error("无法创建推流合成画布 (2D Canvas)");
    }
    this.offscreen = canvas;

    const drawFrame = () => {
      if (!this.running) return;
      ctx.fillStyle = "#080b12";
      ctx.fillRect(0, 0, width, height);

      const src = opts.getVideoSource();
      if (src) {
        const sw = src instanceof HTMLVideoElement ? src.videoWidth : src.width;
        const sh = src instanceof HTMLVideoElement ? src.videoHeight : src.height;
        if (sw > 0 && sh > 0) {
          // Center-crop cover fit to crisp 9:16 Douyin portrait
          const scale = Math.max(width / sw, height / sh);
          const dw = sw * scale;
          const dh = sh * scale;
          const dx = (width - dw) / 2;
          const dy = (height - dh) / 2;
          ctx.drawImage(src, dx, dy, dw, dh);
        }
      }

      if (opts.showAiLabel !== false) {
        const label = opts.aiLabelText || "AI 合成内容 · 虚拟数字人直播";
        ctx.save();
        ctx.font = '600 18px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
        const metrics = ctx.measureText(label);
        const padX = 14;
        const boxW = Math.ceil(metrics.width + padX * 2);
        const boxH = 34;
        const x = 20;
        const y = 24;
        ctx.fillStyle = "rgba(8, 12, 20, 0.56)";
        ctx.strokeStyle = "rgba(255, 255, 255, 0.28)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(x, y, boxW, boxH, 17);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = "rgba(255, 255, 255, 0.92)";
        ctx.textBaseline = "middle";
        ctx.fillText(label, x + padX, y + boxH / 2 + 0.5);
        ctx.restore();
      }
    };

    // Use setInterval rather than pure rAF so background tab throttling won't freeze RTMP stream!
    drawFrame();
    this.timerId = window.setInterval(drawFrame, Math.round(1000 / fps));

    // Compose video track + mixed audio track (always include a silent keepalive audio track so FFmpeg never blocks!)
    const mixedStream = new MediaStream();
    const canvasStream = canvas.captureStream(fps);
    for (const vt of canvasStream.getVideoTracks()) {
      mixedStream.addTrack(vt);
    }

    const audioCtx = new AudioContext({ sampleRate: 48000 });
    this.audioCtx = audioCtx;
    if (audioCtx.state === "suspended") {
      await audioCtx.resume().catch(() => {});
    }
    const mixDest = audioCtx.createMediaStreamDestination();
    // Silent oscillator at zero gain ensures continuous audio timestamps even during quiet moments
    const osc = audioCtx.createOscillator();
    const silent = audioCtx.createGain();
    silent.gain.value = 0.00001;
    osc.connect(silent);
    silent.connect(mixDest);
    osc.start();

    const extAudio = opts.getAudioStream();
    if (extAudio && extAudio.getAudioTracks().length > 0) {
      try {
        const srcNode = audioCtx.createMediaStreamSource(extAudio);
        srcNode.connect(mixDest);
      } catch {
        // Fallback to silent keepalive if browser blocks media element audio tap
      }
    }
    for (const at of mixDest.stream.getAudioTracks()) {
      mixedStream.addTrack(at);
    }

    // Open Gateway /ws/rtmp-relay WebSocket
    const ws = new WebSocket(opts.wsUrl);
    ws.binaryType = "arraybuffer";
    this.ws = ws;

    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error("连接网关 RTMP 中继超时")), 6000);
      ws.onopen = () => {
        window.clearTimeout(timer);
        resolve();
      };
      ws.onerror = () => {
        window.clearTimeout(timer);
        reject(new Error("无法连接网关 /ws/rtmp-relay"));
      };
    });

    ws.onmessage = (ev) => {
      if (typeof ev.data !== "string") return;
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === "rtmp.status" && msg.status) {
          opts.onStatus(msg.status as LocalRtmpStatus);
          if (msg.status.phase === "error") {
            void this.stop();
          }
        }
      } catch {}
    };

    ws.onclose = () => {
      if (this.running) {
        void this.stop();
      }
    };

    ws.send(
      JSON.stringify({
        type: "start",
        url: opts.url,
        server: opts.server,
        key: opts.key,
        useEnv: opts.useEnv,
        fps,
        videoBitrateKbps,
        audioBitrateKbps,
      })
    );

    const preferredMimes = [
      "video/webm;codecs=h264,opus",
      "video/webm;codecs=vp8,opus",
      "video/webm",
    ];
    const mimeType = preferredMimes.find((m) => MediaRecorder.isTypeSupported(m)) || "";
    const recorder = new MediaRecorder(mixedStream, {
      ...(mimeType ? { mimeType } : {}),
      videoBitsPerSecond: videoBitrateKbps * 1000,
      audioBitsPerSecond: audioBitrateKbps * 1000,
    });
    this.recorder = recorder;

    recorder.ondataavailable = async (ev) => {
      if (!this.running || !ev.data || ev.data.size === 0) return;
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      // Backpressure guard: drop oldest excess if socket buffer exceeds 4MB
      if (this.ws.bufferedAmount > 4 * 1024 * 1024) return;
      const buf = await ev.data.arrayBuffer();
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(buf);
      }
    };

    recorder.start(250);
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.timerId !== null) {
      window.clearInterval(this.timerId);
      this.timerId = null;
    }
    if (this.recorder) {
      try {
        if (this.recorder.state !== "inactive") {
          this.recorder.stop();
        }
        this.recorder.stream.getTracks().forEach((t) => t.stop());
      } catch {}
      this.recorder = null;
    }
    if (this.audioCtx) {
      try {
        await this.audioCtx.close();
      } catch {}
      this.audioCtx = null;
    }
    if (this.ws) {
      try {
        if (this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ type: "stop" }));
        }
        this.ws.close();
      } catch {}
      this.ws = null;
    }
    this.offscreen = null;
    this.opts?.onStatus({
      phase: "idle",
      uptimeSec: 0,
      bytesIn: 0,
      message: "本机 RTMP 推流已停止",
    });
  }
}
