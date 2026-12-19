// Mirrors Vidu's 24 kHz mono 16-bit PCM over the controller connection.
const SAMPLE_RATE = 24000;
const SAMPLES_PER_FRAME = 960;
const FRAME_SECONDS = SAMPLES_PER_FRAME / SAMPLE_RATE;
const HEADER_BYTES = 6;
const START_TIMEOUT_MS = 2500;

function beforeTimeout<T>(operation: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(message)), timeoutMs);
    operation.then(
      (value) => { clearTimeout(timeout); resolve(value); },
      (error) => { clearTimeout(timeout); reject(error); },
    );
  });
}

function audioErrorKind(error: unknown): string {
  if (!(error instanceof DOMException)) return "浏览器未报告原因";
  switch (error.name) {
    case "NotAllowedError": return "浏览器拒绝授权";
    case "NotFoundError": return "输出设备不可用";
    case "AbortError": return "设备或播放初始化中断";
    case "NotSupportedError": return "浏览器不支持该操作";
    case "InvalidStateError": return "音频当前状态不允许操作";
    default: return "浏览器操作失败";
  }
}

async function resumeMonitorClock(context: AudioContext): Promise<void> {
  const deadline = performance.now() + START_TIMEOUT_MS;
  // One retry gives Safari/Chromium a chance to release a temporarily interrupted clock.
  for (let attempt = 0; attempt < 2; attempt++) {
    const remaining = deadline - performance.now();
    if (remaining <= 0 || context.state === "closed") break;
    if (context.state === "running") return;
    try {
      await beforeTimeout(context.resume(), Math.min(1000, remaining), "响应超时");
    } catch (error) {
      if (error instanceof DOMException && error.name === "NotAllowedError") {
        throw new Error("音频时钟未启动：浏览器拒绝授权");
      }
    }
    if ((context as AudioContext).state === "running") return;
    await new Promise<void>((resolve) => setTimeout(resolve, 120));
  }
  if (context.state !== "running") {
    const state = String(context.state);
    const reason = state === "interrupted" ? "时钟仍被系统中断" : state === "closed" ? "时钟已关闭" : "时钟仍处于暂停";
    throw new Error(`音频时钟未启动：${reason}`);
  }
}

export class ViduPcmMonitor {
  private readonly sources = new Set<AudioBufferSourceNode>();
  private lastSequence: number | null = null;
  private nextStart = 0;
  private closed = false;
  private recovering = false;

  private constructor(
    private readonly context: AudioContext,
    private readonly destination: MediaStreamAudioDestinationNode,
    private readonly player: HTMLAudioElement,
    private readonly deviceId: string,
    private readonly delaySeconds: number,
    private readonly onOutputLost: () => void,
  ) {
    context.addEventListener("statechange", this.recoverClock);
    player.addEventListener("sinkchange", this.checkSink);
    player.addEventListener("pause", this.stopOnDeviceChange);
    player.addEventListener("error", this.stopOnDeviceChange);
    navigator.mediaDevices.addEventListener("devicechange", this.stopOnDeviceChange);
  }

  static async open(deviceId: string, delayMs: number, onOutputLost: () => void): Promise<ViduPcmMonitor> {
    if (!deviceId || deviceId === "default" || deviceId === "communications") {
      throw new Error("请选择一张明确的输出声卡");
    }

    const player = new Audio();
    if (typeof player.setSinkId !== "function") throw new Error("此浏览器不支持为音频元素选择声卡");
    const context = new AudioContext({ latencyHint: "interactive" });
    let stream: MediaStream | undefined;
    try {
      const destination = context.createMediaStreamDestination();
      stream = destination.stream;
      player.muted = true;
      player.srcObject = stream;
      // Wake the PCM clock within the click gesture. The muted audio element only
      // starts after the browser confirms the selected sink.
      await Promise.all([
        resumeMonitorClock(context),
        (async () => {
          await beforeTimeout(
            player.setSinkId(deviceId).catch((error) => {
              throw new Error(`设置输出设备失败：${audioErrorKind(error)}`);
            }),
            START_TIMEOUT_MS,
            "设置输出设备超时",
          );
          if (player.sinkId !== deviceId || player.srcObject !== stream) {
            throw new Error("输出设备读回不匹配，已保持静音");
          }
          await beforeTimeout(
            player.play().catch((error) => {
              throw new Error(`音频元素未能开始播放：${audioErrorKind(error)}`);
            }),
            START_TIMEOUT_MS,
            "音频元素开始播放超时",
          );
        })(),
      ]);
      if (player.sinkId !== deviceId) throw new Error("输出设备读回不匹配，已保持静音");
      if (player.paused) throw new Error("音频元素仍处于暂停");
      if (context.state !== "running") await resumeMonitorClock(context);
      const delaySeconds = (Number.isFinite(delayMs) ? Math.max(80, Math.min(delayMs, 2000)) : 500) / 1000;
      const monitor = new ViduPcmMonitor(context, destination, player, deviceId, delaySeconds, onOutputLost);
      player.muted = false;
      return monitor;
    } catch (err) {
      player.muted = true;
      player.pause();
      player.srcObject = null;
      for (const track of stream?.getTracks() ?? []) track.stop();
      void context.close().catch(() => {});
      throw err;
    }
  }

  receive(packet: Uint8Array): void {
    if (packet.byteLength === 2 && packet[1] === 2) {
      this.interrupt();
      return;
    }
    if (packet.byteLength === 2 && packet[1] === 3) {
      this.close();
      return;
    }
    if (this.closed || packet.byteLength !== HEADER_BYTES + SAMPLES_PER_FRAME * 2) return;
    if (this.player.sinkId !== this.deviceId || this.player.paused) {
      this.stopOnDeviceChange();
      return;
    }
    if (this.context.state !== "running" || this.recovering) return;
    const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
    const sequence = view.getUint32(2, true);
    const missedFrames = this.lastSequence === null ? 0 : (sequence - this.lastSequence - 1) >>> 0;
    this.lastSequence = sequence;

    const now = this.context.currentTime;
    const newTurn = packet[1] === 1 || this.nextStart === 0;
    const continuousStart = this.nextStart + missedFrames * FRAME_SECONDS;
    const start = newTurn
      ? Math.max(this.nextStart, now + this.delaySeconds)
      : Math.max(continuousStart, now + 0.02);
    if (start > now + this.delaySeconds + 2) return;

    const audio = this.context.createBuffer(1, SAMPLES_PER_FRAME, SAMPLE_RATE);
    const samples = audio.getChannelData(0);
    for (let i = 0; i < samples.length; i++) {
      samples[i] = view.getInt16(HEADER_BYTES + i * 2, true) / 32768;
    }
    // Time derives from the PCM rate. Vidu sends the first few packets at double speed.
    this.nextStart = start + FRAME_SECONDS;
    const source = this.context.createBufferSource();
    source.buffer = audio;
    source.connect(this.destination);
    this.sources.add(source);
    source.onended = () => {
      source.disconnect();
      this.sources.delete(source);
    };
    source.start(start);
  }

  interrupt(): void {
    for (const source of this.sources) {
      source.stop();
      source.disconnect();
    }
    this.sources.clear();
    this.lastSequence = null;
    this.nextStart = 0;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.player.muted = true;
    this.interrupt();
    this.context.removeEventListener("statechange", this.recoverClock);
    this.player.removeEventListener("sinkchange", this.checkSink);
    this.player.removeEventListener("pause", this.stopOnDeviceChange);
    this.player.removeEventListener("error", this.stopOnDeviceChange);
    navigator.mediaDevices.removeEventListener("devicechange", this.stopOnDeviceChange);
    this.player.pause();
    this.player.srcObject = null;
    for (const track of this.destination.stream.getTracks()) track.stop();
    void this.context.close().catch(() => {});
  }

  private readonly checkSink = () => {
    if (this.player.sinkId !== this.deviceId) this.stopOnDeviceChange();
  };

  private readonly recoverClock = () => {
    if (this.closed || this.recovering || this.context.state === "running") return;
    this.player.muted = true;
    this.interrupt();
    this.recovering = true;
    void resumeMonitorClock(this.context).then(() => {
      if (this.closed) return;
      if (this.player.sinkId !== this.deviceId || this.player.paused) {
        this.stopOnDeviceChange();
        return;
      }
      this.player.muted = false;
    }, this.stopOnDeviceChange).finally(() => { this.recovering = false; });
  };

  // A device change can cause a browser fallback to its system sink. Require another
  // verified connection before playing more audio.
  private readonly stopOnDeviceChange = () => {
    if (this.closed) return;
    this.close();
    this.onOutputLost();
  };
}
