import type { LiveKitTokenGrant } from "@momo/protocol";

export interface LiveKitSessionCallbacks {
  onStateChange?: (state: string) => void;
  onError?: (message: string) => void;
}

interface VideoTrackWaiter {
  resolve: (track: MediaStreamTrack) => void;
  reject: (error: Error) => void;
}

const DEFAULT_VIDEO_TRACK_TIMEOUT_MS = 6000;

/**
 * Thin wrapper around livekit-client for the LocAvatar SFU transport (`TRANSPORT=livekit`).
 * The gateway only signs tokens; the avatar media itself is published by the GPU-side
 * `avatar_publisher` participant. In 1V1 the browser additionally publishes its microphone
 * (AEC/NS/AGC provided by LiveKit), while `/stage` and `/admin` join as subscribers only.
 *
 * Joining is split into `join()` -> `waitForVideoTrack()` -> `activateOn(videoEl)` so the
 * caller can keep the existing MSE fMP4 player alive until the LiveKit video track is
 * actually subscribed (dual-stack switch with real fallback).
 */
export class LocAvatarLiveKitSession {
  private room: import("livekit-client").Room | null = null;
  private attachedAudioEls: HTMLAudioElement[] = [];
  private attachedVideoTracks: Array<{ detach: (el?: HTMLMediaElement) => void }> = [];
  private grant: LiveKitTokenGrant | null = null;
  private callbacks: LiveKitSessionCallbacks = {};
  private pendingVideoTrack: MediaStreamTrack | null = null;
  private videoWaiters: VideoTrackWaiter[] = [];
  private targetVideo: HTMLVideoElement | null = null;
  private videoAttached = false;
  private reconnectAttempted = false;
  private leaving = false;

  get active(): boolean {
    return Boolean(this.room);
  }

  get role(): "publisher" | "subscriber" | null {
    return this.grant?.role ?? null;
  }

  get hasVideo(): boolean {
    return this.videoAttached;
  }

  async join(grant: LiveKitTokenGrant, callbacks: LiveKitSessionCallbacks = {}): Promise<void> {
    const lk = await import("livekit-client");
    if (this.room) await this.leave();
    this.grant = grant;
    this.callbacks = callbacks;
    this.reconnectAttempted = false;
    this.leaving = false;
    this.pendingVideoTrack = null;
    this.videoAttached = false;
    this.rejectVideoWaiters(new Error("LiveKit 会话已重建"));
    const room = new lk.Room({ adaptiveStream: false, dynacast: false });
    this.room = room;

    room.on(lk.RoomEvent.TrackSubscribed, (track) => {
      if (this.room !== room) return;
      if (track.kind === "video") {
        this.pendingVideoTrack = track.mediaStreamTrack;
        const waiters = this.videoWaiters.splice(0);
        for (const waiter of waiters) waiter.resolve(track.mediaStreamTrack);
        if (this.targetVideo) this.attachVideoTrack(track);
        callbacks.onStateChange?.("已订阅数字人视频轨");
      } else if (track.kind === "audio") {
        this.attachAudioTrack(track);
      }
    });
    room.on(lk.RoomEvent.TrackSubscriptionFailed, (trackSid: string, participant: any, reason?: any) => {
      if (this.room !== room) return;
      let kind = "media";
      try {
        kind = participant?.getTrackPublication?.(trackSid)?.kind ?? "media";
      } catch {}
      const message = `订阅 ${kind} 轨失败${reason ? `: ${String(reason)}` : ""}`;
      callbacks.onError?.(message);
      if (kind === "video") this.rejectVideoWaiters(new Error(message));
    });
    room.on(lk.RoomEvent.Disconnected, () => {
      if (this.room !== room || this.leaving) return;
      callbacks.onStateChange?.("LiveKit 已断开");
      if (!this.reconnectAttempted && this.grant) {
        this.reconnectAttempted = true;
        callbacks.onStateChange?.("LiveKit 断开，尝试重连一次");
        void room.connect(this.grant.url, this.grant.token).catch((err: unknown) => {
          if (this.room !== room || this.leaving) return;
          callbacks.onError?.(err instanceof Error ? err.message : String(err));
          void this.leave();
        });
      } else {
        callbacks.onError?.("LiveKit 已断开");
      }
    });
    room.on(lk.RoomEvent.Reconnecting, () => {
      if (this.room !== room) return;
      callbacks.onStateChange?.("LiveKit 重连中");
    });
    room.on(lk.RoomEvent.Reconnected, () => {
      if (this.room !== room) return;
      callbacks.onStateChange?.("LiveKit 已重连");
    });

    try {
      await room.connect(grant.url, grant.token);
      if (grant.role === "publisher") {
        await room.localParticipant.setMicrophoneEnabled(true);
      }
      callbacks.onStateChange?.(`已加入房间 ${grant.room} (${grant.role})`);
    } catch (err) {
      await this.leave();
      const message = err instanceof Error ? err.message : String(err);
      callbacks.onError?.(message);
      throw err;
    }
  }

  /** Resolves once the remote avatar video track has been subscribed. */
  waitForVideoTrack(timeoutMs: number = DEFAULT_VIDEO_TRACK_TIMEOUT_MS): Promise<MediaStreamTrack> {
    if (this.pendingVideoTrack) return Promise.resolve(this.pendingVideoTrack);
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer =
        typeof setTimeout === "function"
          ? setTimeout(() => {
              if (settled) return;
              settled = true;
              const idx = this.videoWaiters.indexOf(waiter);
              if (idx >= 0) this.videoWaiters.splice(idx, 1);
              reject(new Error(`LiveKit 等待视频轨超时 (${timeoutMs}ms)`));
            }, timeoutMs)
          : null;
      const waiter: VideoTrackWaiter = {
        resolve: (track) => {
          if (settled) return;
          settled = true;
          if (timer !== null) clearTimeout(timer);
          resolve(track);
        },
        reject: (error) => {
          if (settled) return;
          settled = true;
          if (timer !== null) clearTimeout(timer);
          reject(error);
        },
      };
      this.videoWaiters.push(waiter);
    });
  }

  /** Attaches the subscribed video track to the target element. */
  activateOn(video: HTMLVideoElement): void {
    this.targetVideo = video;
    if (this.pendingVideoTrack) {
      const track = this.pendingVideoTrack;
      try {
        video.srcObject = new MediaStream([track]);
      } catch {}
      this.videoAttached = true;
      try {
        void video.play().catch(() => {});
      } catch {}
    }
  }

  private attachVideoTrack(track: import("livekit-client").RemoteTrack): void {
    const video = this.targetVideo;
    if (!video) return;
    try {
      track.attach(video);
      this.attachedVideoTracks.push(track);
    } catch {
      // Fallback: attach mediaStreamTrack directly (track.attach can be async on some browsers).
      try {
        video.srcObject = new MediaStream([track.mediaStreamTrack]);
      } catch {}
    }
    this.videoAttached = true;
    try {
      void video.play().catch(() => {});
    } catch {}
  }

  private attachAudioTrack(track: import("livekit-client").RemoteTrack): void {
    const el = track.attach() as HTMLAudioElement;
    el.autoplay = true;
    el.style.display = "none";
    document.body.appendChild(el);
    this.attachedAudioEls.push(el);
    void el.play().catch(() => {});
  }

  private rejectVideoWaiters(error: Error): void {
    const waiters = this.videoWaiters.splice(0);
    for (const waiter of waiters) waiter.reject(error);
  }

  async leave(): Promise<void> {
    this.leaving = true;
    this.rejectVideoWaiters(new Error("LiveKit session left"));
    const room = this.room;
    this.room = null;
    for (const track of this.attachedVideoTracks) {
      try {
        track.detach();
      } catch {}
    }
    this.attachedVideoTracks = [];
    for (const el of this.attachedAudioEls) {
      try {
        el.remove();
      } catch {}
    }
    this.attachedAudioEls = [];
    // Do not clear targetVideo.srcObject here: on Hot-swap the new session may already be
    // attached to the same <video> element. Track detach + room.disconnect handle cleanup.
    this.targetVideo = null;
    this.grant = null;
    this.pendingVideoTrack = null;
    this.videoAttached = false;
    this.callbacks = {};
    if (room) {
      try {
        room.removeAllListeners();
      } catch {}
      try {
        await room.disconnect();
      } catch {}
    }
  }
}
