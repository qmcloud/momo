import { EventEmitter } from "node:events";
import net from "node:net";
import tls from "node:tls";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";

export type RtmpRelayPhase = "idle" | "starting" | "live" | "stopping" | "error";

export interface RtmpRelayStatus {
  phase: RtmpRelayPhase;
  maskedUrl?: string;
  encoder?: string;
  startedAt?: number;
  uptimeSec: number;
  bytesIn: number;
  videoBitrateKbps?: number;
  fps?: number;
  message?: string;
  lastError?: string;
}

export interface RtmpProbeResult {
  ok: boolean;
  protocol?: "rtmp" | "rtmps";
  host?: string;
  port?: number;
  maskedUrl?: string;
  rttMs?: number;
  error?: string;
}

/**
 * Combine a split RTMP server URL + stream key (standard Douyin / OBS format)
 * or normalize a single complete rtmp:// / rtmps:// URL.
 */
export function composeRtmpUrl(serverOrFull?: string, streamKey?: string): string {
  const base = (serverOrFull || "").trim();
  const key = (streamKey || "").trim();
  if (!base) return "";
  if (!/^rtmps?:\/\//i.test(base)) return "";
  if (!key) return base;
  const cleanBase = base.replace(/\/+$/, "");
  const cleanKey = key.replace(/^\/+/, "");
  return `${cleanBase}/${cleanKey}`;
}

export function isValidRtmpUrl(url: string): boolean {
  const trimmed = (url || "").trim();
  if (!/^rtmps?:\/\//i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Redact stream key and query signature so private Douyin push credentials
 * never leak into logs, diagnostics exports, or UI screenshots.
 */
export function maskRtmpUrl(url?: string): string {
  if (!url) return "";
  try {
    const parsed = new URL(url.trim());
    const segs = parsed.pathname.split("/").filter(Boolean);
    if (segs.length <= 1) {
      return `${parsed.protocol}//${parsed.host}/${segs[0] ? "***" : ""}`;
    }
    const appPath = segs.slice(0, -1).join("/");
    const last = segs[segs.length - 1] || "";
    const prefix = last.length > 6 ? `${last.slice(0, 4)}***` : "***";
    return `${parsed.protocol}//${parsed.host}/${appPath}/${prefix}`;
  } catch {
    return "rtmp://***";
  }
}

/**
 * Non-invasive TCP/TLS reachability check for an RTMP/RTMPS ingest endpoint.
 * Verifies DNS + network route + TLS handshake without publishing frames.
 */
export function probeRtmpEndpoint(rtmpUrl: string, timeoutMs = 4500): Promise<RtmpProbeResult> {
  const trimmed = (rtmpUrl || "").trim();
  if (!isValidRtmpUrl(trimmed)) {
    return Promise.resolve({
      ok: false,
      error: "推流地址格式无效，必须以 rtmp:// 或 rtmps:// 开头",
    });
  }
  const parsed = new URL(trimmed);
  const protocol: "rtmp" | "rtmps" = parsed.protocol.toLowerCase() === "rtmps:" ? "rtmps" : "rtmp";
  const host = parsed.hostname;
  const port = parsed.port ? Number(parsed.port) : protocol === "rtmps" ? 443 : 1935;
  const maskedUrl = maskRtmpUrl(trimmed);

  return new Promise((resolve) => {
    const t0 = Date.now();
    let settled = false;
    const finish = (res: RtmpProbeResult) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };

    const socket =
      protocol === "rtmps"
        ? tls.connect({ host, port, servername: host, rejectUnauthorized: true })
        : net.createConnection({ host, port });

    socket.setTimeout(timeoutMs);

    const onReady = () => {
      const rttMs = Date.now() - t0;
      socket.destroy();
      finish({ ok: true, protocol, host, port, maskedUrl, rttMs });
    };

    if (protocol === "rtmps") {
      socket.once("secureConnect", onReady);
    } else {
      socket.once("connect", onReady);
    }

    socket.once("timeout", () => {
      socket.destroy();
      finish({
        ok: false,
        protocol,
        host,
        port,
        maskedUrl,
        error: `连接 ${host}:${port} 超时（>${timeoutMs}ms），请检查网络或代理设置`,
      });
    });

    socket.once("error", (err) => {
      socket.destroy();
      finish({
        ok: false,
        protocol,
        host,
        port,
        maskedUrl,
        error: `无法连接 ${host}:${port}：${err.message}`,
      });
    });
  });
}

let cachedFfmpegProbe: { available: boolean; preferredEncoder: string; version: string } | null = null;

export function detectFfmpegCapabilities(): {
  available: boolean;
  preferredEncoder: string;
  version: string;
} {
  if (cachedFfmpegProbe) return cachedFfmpegProbe;
  const ver = spawnSync("ffmpeg", ["-version"], { encoding: "utf-8", timeout: 4000 });
  if (ver.status !== 0) {
    cachedFfmpegProbe = { available: false, preferredEncoder: "none", version: "" };
    return cachedFfmpegProbe;
  }
  const firstLine = (ver.stdout || "").split("\n")[0]?.trim() || "ffmpeg";
  let preferredEncoder = "libx264";
  if (process.platform === "darwin") {
    const enc = spawnSync("ffmpeg", ["-hide_banner", "-encoders"], {
      encoding: "utf-8",
      timeout: 4000,
    });
    if ((enc.stdout || "").includes("h264_videotoolbox")) {
      preferredEncoder = "h264_videotoolbox";
    }
  }
  cachedFfmpegProbe = { available: true, preferredEncoder, version: firstLine };
  return cachedFfmpegProbe;
}

export interface LocalRtmpStartOptions {
  rtmpUrl: string;
  fps?: number;
  videoBitrateKbps?: number;
  audioBitrateKbps?: number;
  width?: number;
  height?: number;
}

/**
 * Local FFmpeg RTMP Relay:
 * Ingests browser MediaRecorder WebM/VP8/H264+Opus chunks over stdin pipe
 * and transcodes to Douyin-compliant FLV (H.264 yuv420p CFR 30fps, 2s GOP, AAC 44.1kHz stereo).
 */
export class LocalRtmpRelay extends EventEmitter {
  private proc: ChildProcess | null = null;
  private statusState: RtmpRelayStatus = {
    phase: "idle",
    uptimeSec: 0,
    bytesIn: 0,
  };
  private startedAt = 0;
  private bytesIn = 0;
  private stopping = false;
  private stderrTail = "";

  get status(): RtmpRelayStatus {
    return {
      ...this.statusState,
      bytesIn: this.bytesIn,
      uptimeSec: this.startedAt && this.statusState.phase === "live"
        ? Math.max(0, Math.round((Date.now() - this.startedAt) / 1000))
        : this.statusState.uptimeSec,
    };
  }

  get isActive(): boolean {
    return Boolean(this.proc && !this.proc.killed && (this.statusState.phase === "starting" || this.statusState.phase === "live"));
  }

  private emitStatus(patch: Partial<RtmpRelayStatus>): void {
    this.statusState = {
      ...this.statusState,
      ...patch,
      bytesIn: this.bytesIn,
      uptimeSec: this.startedAt && (patch.phase ?? this.statusState.phase) === "live"
        ? Math.max(0, Math.round((Date.now() - this.startedAt) / 1000))
        : patch.uptimeSec ?? this.statusState.uptimeSec,
    };
    this.emit("status", this.status);
  }

  async start(opts: LocalRtmpStartOptions): Promise<void> {
    const url = (opts.rtmpUrl || "").trim();
    if (!isValidRtmpUrl(url)) {
      throw new Error("推流地址无效，需要 rtmp:// 或 rtmps:// 开头");
    }
    const caps = detectFfmpegCapabilities();
    if (!caps.available) {
      throw new Error("本机未检测到 ffmpeg，请先运行 brew install ffmpeg");
    }

    if (this.proc) {
      await this.stop("restart");
    }

    const fps = Math.max(15, Math.min(60, Math.round(opts.fps || 30)));
    const videoBitrateKbps = Math.max(1200, Math.min(8000, Math.round(opts.videoBitrateKbps || 3500)));
    const audioBitrateKbps = Math.max(64, Math.min(256, Math.round(opts.audioBitrateKbps || 128)));
    const maxrateKbps = Math.round(videoBitrateKbps * 1.25);
    const bufsizeKbps = videoBitrateKbps * 2;
    const gop = fps * 2; // Douyin LIVE recommends 2-second keyframe interval (GOP = 2 * fps)
    const maskedUrl = maskRtmpUrl(url);

    this.stopping = false;
    this.bytesIn = 0;
    this.stderrTail = "";
    this.startedAt = Date.now();

    const videoArgs =
      caps.preferredEncoder === "h264_videotoolbox"
        ? [
            "-c:v", "h264_videotoolbox",
            "-profile:v", "high",
            "-realtime", "true",
            "-b:v", `${videoBitrateKbps}k`,
            "-maxrate", `${maxrateKbps}k`,
            "-bufsize", `${bufsizeKbps}k`,
            "-pix_fmt", "yuv420p",
          ]
        : [
            "-c:v", "libx264",
            "-preset", "veryfast",
            "-tune", "zerolatency",
            "-profile:v", "high",
            "-b:v", `${videoBitrateKbps}k`,
            "-maxrate", `${maxrateKbps}k`,
            "-bufsize", `${bufsizeKbps}k`,
            "-pix_fmt", "yuv420p",
          ];

    const args = [
      "-hide_banner",
      "-loglevel", "warning",
      "-fflags", "+genpts+nobuffer",
      "-thread_queue_size", "512",
      "-i", "pipe:0",
      ...videoArgs,
      "-r", String(fps),
      "-g", String(gop),
      "-keyint_min", String(gop),
      "-c:a", "aac",
      "-b:a", `${audioBitrateKbps}k`,
      "-ar", "44100",
      "-ac", "2",
      "-flvflags", "no_duration_filesize",
      "-f", "flv",
      url,
    ];

    this.emitStatus({
      phase: "starting",
      maskedUrl,
      encoder: caps.preferredEncoder,
      startedAt: this.startedAt,
      uptimeSec: 0,
      videoBitrateKbps,
      fps,
      lastError: undefined,
      message: `正在通过 ${caps.preferredEncoder} 连接推流服务器 ${maskedUrl}...`,
    });

    const proc = spawn("ffmpeg", args, {
      stdio: ["pipe", "ignore", "pipe"],
    });
    this.proc = proc;

    proc.stdin?.on("error", (err: NodeJS.ErrnoException) => {
      if (this.stopping || err.code === "EPIPE") return;
      this.emit("log", "warn", `FFmpeg RTMP stdin 写入异常: ${err.message}`);
    });

    proc.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf-8").trim();
      if (!text) return;
      // Redact full RTMP URL if ffmpeg prints it in warning/error text
      const safeText = text.replace(/rtmps?:\/\/[^\s'"]+/gi, maskedUrl);
      this.stderrTail = (this.stderrTail + "\n" + safeText).slice(-800);
      if (/error|failed|refused|reset|broken pipe|403|404|unauthorized/i.test(safeText)) {
        this.emit("log", "warn", `FFmpeg RTMP: ${safeText.slice(0, 220)}`);
      }
    });

    proc.once("error", (err) => {
      this.proc = null;
      this.emitStatus({
        phase: "error",
        lastError: err.message,
        message: `FFmpeg 启动失败：${err.message}`,
      });
    });

    proc.once("close", (code, signal) => {
      if (this.proc === proc) {
        this.proc = null;
      }
      const elapsed = this.startedAt ? Math.round((Date.now() - this.startedAt) / 1000) : 0;
      if (this.stopping || code === 0 || signal === "SIGTERM" || signal === "SIGINT") {
        this.emitStatus({
          phase: "idle",
          uptimeSec: elapsed,
          message: "本机 RTMP 推流已停止",
        });
      } else {
        const tail = this.stderrTail.split("\n").filter(Boolean).slice(-2).join(" | ");
        const errMsg = tail || `FFmpeg 异常退出 (code=${code}, signal=${signal || "none"})`;
        this.emitStatus({
          phase: "error",
          uptimeSec: elapsed,
          lastError: errMsg,
          message: `RTMP 推流中断：${errMsg.slice(0, 140)}`,
        });
      }
    });

    this.emitStatus({
      phase: "live",
      maskedUrl,
      encoder: caps.preferredEncoder,
      startedAt: this.startedAt,
      videoBitrateKbps,
      fps,
      message: `本机 FFmpeg 直推中 (${caps.preferredEncoder} · ${fps}fps · ${videoBitrateKbps}kbps → ${maskedUrl})`,
    });
  }

  writeChunk(chunk: Buffer): boolean {
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed || this.stopping) {
      return false;
    }
    this.bytesIn += chunk.byteLength;
    try {
      return this.proc.stdin.write(chunk);
    } catch {
      return false;
    }
  }

  async stop(reason = "manual"): Promise<void> {
    const proc = this.proc;
    if (!proc) {
      if (this.statusState.phase !== "idle") {
        this.emitStatus({ phase: "idle", message: "本机 RTMP 推流已停止" });
      }
      return;
    }
    this.stopping = true;
    this.emitStatus({ phase: "stopping", message: `正在停止本机 RTMP 推流 (${reason})...` });

    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(killTimer);
        resolve();
      };
      const killTimer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {}
        finish();
      }, 2500);

      proc.once("close", finish);
      try {
        proc.stdin?.end();
      } catch {}
      setTimeout(() => {
        if (!done) {
          try {
            proc.kill("SIGTERM");
          } catch {}
        }
      }, 300);
    });
  }
}
