export interface VideoVolumeDuckerOptions {
  /** Returns the video element currently playing the LocAvatar stream. */
  getVideo: () => HTMLVideoElement | null;
  /** Volume applied while local user speech is detected (default 0.25). */
  duckedVolume?: number;
  /** Volume restored when not ducked (default 1). */
  normalVolume?: number;
  /** Volume delta per ramp tick (default 0.08). */
  step?: number;
  /** Ramp tick interval in ms (default 40). */
  intervalMs?: number;
}

/**
 * Smoothly attenuates the `<video>` element's own audio output when the local
 * user starts talking. LocAvatar audio is decoded by the `<video>` element
 * (not AudioEngine), so we ramp `video.volume` directly instead of rerouting
 * the MSE stream through Web Audio (which breaks on some browsers).
 */
export class VideoVolumeDucker {
  private readonly getVideo: () => HTMLVideoElement | null;
  private readonly duckedVolume: number;
  private readonly normalVolume: number;
  private readonly step: number;
  private readonly intervalMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private targetVolume: number;
  private duckedState = false;

  constructor(opts: VideoVolumeDuckerOptions) {
    this.getVideo = opts.getVideo;
    this.duckedVolume = Math.max(0, Math.min(1, opts.duckedVolume ?? 0.25));
    this.normalVolume = Math.max(0, Math.min(1, opts.normalVolume ?? 1));
    this.step = Math.max(0.01, opts.step ?? 0.08);
    this.intervalMs = Math.max(16, opts.intervalMs ?? 40);
    this.targetVolume = this.normalVolume;
  }

  get ducked(): boolean {
    return this.duckedState;
  }

  setDucked(ducked: boolean): void {
    if (this.duckedState === ducked) return;
    this.duckedState = ducked;
    this.targetVolume = ducked ? this.duckedVolume : this.normalVolume;
    this.ensureTimer();
  }

  /** Immediately restore full volume (e.g. on hangup). */
  reset(): void {
    this.duckedState = false;
    this.targetVolume = this.normalVolume;
    this.stopTimer();
    const video = this.getVideo();
    if (video) {
      try {
        video.volume = this.normalVolume;
      } catch {}
    }
  }

  dispose(): void {
    this.stopTimer();
  }

  private ensureTimer(): void {
    if (this.timer !== null) return;
    if (!this.tick()) return;
    if (typeof setInterval !== "function") return;
    this.timer = setInterval(() => {
      if (!this.tick()) this.stopTimer();
    }, this.intervalMs);
  }

  private stopTimer(): void {
    if (this.timer !== null) {
      clearInterval(this.timer as unknown as number);
      this.timer = null;
    }
  }

  /** Applies one ramp step. Returns true while more steps are needed. */
  private tick(): boolean {
    const video = this.getVideo();
    if (!video) return false;
    let current = video.volume;
    if (!Number.isFinite(current)) current = this.normalVolume;
    const delta = this.targetVolume - current;
    if (Math.abs(delta) <= this.step) {
      try {
        video.volume = this.targetVolume;
      } catch {}
      return false;
    }
    try {
      video.volume = Math.max(0, Math.min(1, current + Math.sign(delta) * this.step));
    } catch {
      return false;
    }
    return true;
  }
}
