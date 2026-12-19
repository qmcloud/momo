export interface AudioClockState {
  playing: boolean;
  runId?: string;
  turnId?: string;
  videoKey: string | null;
  progress: number;
  rms: number;
  queuedMs: number;
}

export interface AudioEngineCallbacks {
  onMicChunk: (pcm16Bytes: Uint8Array, rms: number, captureSamples: number) => void;
  onClock: (clock: AudioClockState) => void;
  onChunkDone?: (info: { runId: string; turnId: string; chunkId: string }) => void;
  onSegmentDone: (info: {
    runId: string;
    turnId: string;
    chunkIds: string[];
    videoKey: string | null;
  }) => void;
  onInterrupted: (info: { runId: string; turnId: string; playedAudioMs: number }) => void;
  onUnderrun?: (info: { active: boolean; runId: string; durationMs?: number }) => void;
}

export class AudioEngine {
  private ctx: AudioContext | null = null;
  private micStream: MediaStream | null = null;
  private micNode: AudioWorkletNode | null = null;
  private playerNode: AudioWorkletNode | null = null;
  private playerCompressor: DynamicsCompressorNode | null = null;
  private playerMakeupGain: GainNode | null = null;
  private playerGain: GainNode | null = null;
  private broadcastDest: MediaStreamAudioDestinationNode | null = null;
  private outputDeviceId = "";
  private ducked = false;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private silentGain: GainNode | null = null;
  private cb: AudioEngineCallbacks;
  public captureSamples = 0;

  constructor(cb: AudioEngineCallbacks) {
    this.cb = cb;
  }

  async ensurePlayer(): Promise<void> {
    if (!this.ctx) {
      this.ctx = new AudioContext({ latencyHint: "interactive" });
      if (this.outputDeviceId) {
        await this.applySinkToContext(this.outputDeviceId);
      }
    }
    if (this.ctx.state === "suspended") {
      await this.ctx.resume();
    }
    if (!this.playerNode) {
      await this.ctx.audioWorklet.addModule("/worklets/pcm-player-processor.js");
      this.playerNode = new AudioWorkletNode(this.ctx, "pcm-player-processor", {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [1],
      });
      // Studio broadcast loudness leveling: evens out MOSS TTS phrase-to-phrase volume swings without pumping!
      if (typeof this.ctx.createDynamicsCompressor === "function") {
        this.playerCompressor = this.ctx.createDynamicsCompressor();
        this.playerCompressor.threshold.value = -18;
        this.playerCompressor.knee.value = 14;
        this.playerCompressor.ratio.value = 3.0;
        this.playerCompressor.attack.value = 0.015;
        this.playerCompressor.release.value = 0.18;
      }
      this.playerMakeupGain = this.ctx.createGain();
      this.playerMakeupGain.gain.value = 1.08;
      this.playerGain = this.ctx.createGain();
      this.playerGain.gain.value = 1.0;
      if (this.playerCompressor) {
        this.playerNode.connect(this.playerCompressor);
        this.playerCompressor.connect(this.playerMakeupGain);
      } else {
        this.playerNode.connect(this.playerMakeupGain);
      }
      this.playerMakeupGain.connect(this.playerGain);
      this.playerGain.connect(this.ctx.destination);
      if (typeof this.ctx.createMediaStreamDestination === "function") {
        this.broadcastDest = this.ctx.createMediaStreamDestination();
        this.playerGain.connect(this.broadcastDest);
      }
      this.playerNode.port.onmessage = (e) => {
        const msg = e.data;
        if (!msg) return;
        if (msg.type === "clock") {
          this.cb.onClock(msg);
        } else if (msg.type === "chunkDone") {
          this.cb.onChunkDone?.(msg);
        } else if (msg.type === "segmentDone") {
          this.cb.onSegmentDone(msg);
        } else if (msg.type === "interrupted") {
          this.cb.onInterrupted(msg);
        } else if (msg.type === "underrun") {
          this.cb.onUnderrun?.(msg);
        }
      };
    }
  }

  async startMic(): Promise<void> {
    await this.ensurePlayer();
    // Always clean up any stale mic capture before creating a fresh stream (prevents duplicate capture on retry)
    if (this.micNode || this.micStream) {
      this.stopMic();
    }
    this.captureSamples = 0;

    this.micStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    });

    await this.ctx!.audioWorklet.addModule("/worklets/mic-capture-processor.js");
    this.micSource = this.ctx!.createMediaStreamSource(this.micStream);
    this.micNode = new AudioWorkletNode(this.ctx!, "mic-capture-processor");
    // Connect through zero-gain sink so AudioWorklet keeps running without local echo
    this.silentGain = this.ctx!.createGain();
    this.silentGain.gain.value = 0;
    this.micSource.connect(this.micNode);
    this.micNode.connect(this.silentGain);
    this.silentGain.connect(this.ctx!.destination);

    this.micNode.port.onmessage = (e) => {
      const { pcmBuffer, rms, captureSamples } = e.data as {
        pcmBuffer: ArrayBuffer;
        rms: number;
        captureSamples: number;
      };
      this.captureSamples = captureSamples;
      this.cb.onMicChunk(new Uint8Array(pcmBuffer), rms, captureSamples);
    };
  }

  setMicMuted(muted: boolean): void {
    this.micNode?.port.postMessage({ muted });
  }

  stopMic(): void {
    if (this.micSource) {
      this.micSource.disconnect();
      this.micSource = null;
    }
    if (this.micNode) {
      this.micNode.disconnect();
      this.micNode = null;
    }
    if (this.silentGain) {
      this.silentGain.disconnect();
      this.silentGain = null;
    }
    if (this.micStream) {
      for (const track of this.micStream.getTracks()) track.stop();
      this.micStream = null;
    }
  }

  enqueuePcm(params: {
    runId: string;
    turnId: string;
    chunkIds: string[];
    chunkOffsets?: Array<{ id: string; endSample: number }>;
    sampleRate: number;
    pcm: Uint8Array;
    videoKey?: string | null;
    isFinal?: boolean;
  }): void {
    if (!this.playerNode) return;
    // Copy into clean transferable ArrayBuffer
    const copy = new Uint8Array(params.pcm.byteLength);
    copy.set(params.pcm);
    this.playerNode.port.postMessage(
      {
        type: "enqueue",
        runId: params.runId,
        turnId: params.turnId,
        chunkIds: params.chunkIds,
        chunkOffsets: params.chunkOffsets ?? [],
        sampleRate: params.sampleRate,
        videoKey: params.videoKey ?? null,
        isFinal: Boolean(params.isFinal),
        pcmBuffer: copy.buffer,
      },
      [copy.buffer]
    );
  }

  resetCaptureSamples(): void {
    this.captureSamples = 0;
    this.micNode?.port.postMessage({ resetSamples: true });
  }

  markTurnEnding(runId: string): void {
    this.playerNode?.port.postMessage({ type: "markTurnEnding", runId });
  }

  markTurnFinished(runId: string): void {
    this.playerNode?.port.postMessage({ type: "markTurnFinished", runId });
  }

  /**
   * Reversible local speech ducking: smoothly lowers AI playback gain during sustained
   * near-end speech without discarding queued PCM or altering playback receipts.
   */
  setDucking(active: boolean): void {
    if (this.ducked === active) return;
    this.ducked = active;
    if (!this.playerGain || !this.ctx) return;
    const now = this.ctx.currentTime;
    // Gentle, musical duck target (0.24 = -12.4dB) with smooth recovery to avoid jarring volume jumps
    const target = active ? 0.24 : 1.0;
    const tau = active ? 0.045 : 0.24;
    try {
      this.playerGain.gain.cancelScheduledValues(now);
      this.playerGain.gain.setTargetAtTime(target, now, tau);
    } catch {
      this.playerGain.gain.value = target;
    }
  }

  interrupt(runId?: string, turnId?: string): void {
    this.setDucking(false);
    this.playerNode?.port.postMessage({
      type: "interrupt",
      runId: runId ?? "",
      turnId: turnId ?? "",
    });
  }

  private async applySinkToContext(deviceId: string): Promise<{ ok: boolean; unsupported?: boolean; error?: string }> {
    const anyCtx = this.ctx as (AudioContext & { setSinkId?: (id: string) => Promise<void> }) | null;
    if (!anyCtx) return { ok: true };
    if (typeof anyCtx.setSinkId !== "function") {
      return { ok: false, unsupported: true, error: "当前浏览器不支持 AudioContext.setSinkId（请使用最新版 Chrome/Edge）" };
    }
    try {
      await anyCtx.setSinkId(deviceId || "");
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async setOutputDevice(deviceId: string): Promise<{ ok: boolean; unsupported?: boolean; error?: string }> {
    this.outputDeviceId = deviceId || "";
    return this.applySinkToContext(this.outputDeviceId);
  }

  async playTestBeep(durationMs = 700): Promise<void> {
    await this.ensurePlayer();
    if (!this.ctx || !this.playerGain) return;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const env = this.ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(523.25, now); // C5
    osc.frequency.setValueAtTime(659.25, now + 0.22); // E5
    osc.frequency.setValueAtTime(783.99, now + 0.44); // G5
    env.gain.setValueAtTime(0.001, now);
    env.gain.linearRampToValueAtTime(0.22, now + 0.03);
    env.gain.setValueAtTime(0.22, now + durationMs / 1000 - 0.08);
    env.gain.linearRampToValueAtTime(0.001, now + durationMs / 1000);
    osc.connect(env);
    env.connect(this.playerGain);
    osc.start(now);
    osc.stop(now + durationMs / 1000 + 0.02);
  }

  getBroadcastAudioStream(): MediaStream | null {
    return this.broadcastDest?.stream ?? null;
  }

  clearPlayback(): void {
    this.setDucking(false);
    this.playerNode?.port.postMessage({ type: "clear" });
  }

  async dispose(): Promise<void> {
    this.stopMic();
    this.clearPlayback();
    if (this.broadcastDest) {
      this.broadcastDest.disconnect();
      this.broadcastDest = null;
    }
    if (this.playerGain) {
      this.playerGain.disconnect();
      this.playerGain = null;
    }
    if (this.playerMakeupGain) {
      this.playerMakeupGain.disconnect();
      this.playerMakeupGain = null;
    }
    if (this.playerCompressor) {
      this.playerCompressor.disconnect();
      this.playerCompressor = null;
    }
    if (this.playerNode) {
      this.playerNode.disconnect();
      this.playerNode = null;
    }
    if (this.ctx) {
      await this.ctx.close();
      this.ctx = null;
    }
  }
}
