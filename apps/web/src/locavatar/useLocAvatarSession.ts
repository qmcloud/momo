import { useCallback, useEffect, useRef, useState } from "react";
import type {
  AppMode,
  ClientControlMessage,
  LiveKitTokenGrant,
  LocAvatarClientDiagnostics,
} from "@momo/protocol";
import { LocAvatarPlayer } from "./locAvatarPlayer";
import { LocAvatarLiveKitSession } from "./livekitSession";
import { VideoVolumeDucker } from "./locAvatarDucking";

export interface UseLocAvatarSessionOptions {
  /** Returns the <video> element used for the LocAvatar MSE / LiveKit stack. */
  getVideo: () => HTMLVideoElement | null;
  getAppMode: () => AppMode;
  /** True when the current mode resolves to the LocAvatar backend. */
  isLocAvatarBackend: () => boolean;
  sendControl: (msg: ClientControlMessage) => void;
  pushLog: (level: "info" | "warn" | "error", source: string, message: string) => void;
}

/**
 * Owns the LocAvatar playback stack: MSE player, LiveKit SFU session (dual-stack switch),
 * local voice ducking, diagnostics reporting and beforeunload cleanup.
 * Moved out of App.tsx (P1-2) without behavior changes.
 */
export function useLocAvatarSession(opts: UseLocAvatarSessionOptions) {
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const playerRef = useRef<LocAvatarPlayer | null>(null);
  const livekitRef = useRef<LocAvatarLiveKitSession | null>(null);
  const duckerRef = useRef<VideoVolumeDucker | null>(null);
  const transportRef = useRef<"ws" | "livekit">("ws");
  const lastLkErrorRef = useRef("");
  const lastVoiceTsRef = useRef(0);
  const [videoVisible, setVideoVisible] = useState(false);

  /** Stops the MSE player, leaves LiveKit and resets transport to ws. */
  const stopPlayback = useCallback(() => {
    playerRef.current?.stop();
    playerRef.current = null;
    void livekitRef.current?.leave();
    livekitRef.current = null;
    transportRef.current = "ws";
    setVideoVisible(false);
  }, []);

  /** Hangup/reset semantics: stops playback, restores video volume and clears last LiveKit error. */
  const resetPlayback = useCallback(() => {
    stopPlayback();
    duckerRef.current?.reset();
    lastLkErrorRef.current = "";
  }, [stopPlayback]);

  /** Unmount cleanup: stop player, leave LiveKit and dispose the ducker (does not touch UI state). */
  const disposePlayback = useCallback(() => {
    playerRef.current?.stop();
    playerRef.current = null;
    void livekitRef.current?.leave();
    livekitRef.current = null;
    duckerRef.current?.dispose();
  }, []);

  /** Creates a fresh MSE player + ducker on the <video> element (WS fMP4 path). */
  const startSession = useCallback(async () => {
    const { getVideo, getAppMode, pushLog } = optsRef.current;
    const videoEl = getVideo();
    if (!videoEl) return;
    try {
      playerRef.current?.stop();
      void livekitRef.current?.leave();
      livekitRef.current = null;
      transportRef.current = "ws";
      duckerRef.current?.dispose();
      const ducker = new VideoVolumeDucker({ getVideo: () => optsRef.current.getVideo() });
      duckerRef.current = ducker;
      ducker.reset();
      const player = new LocAvatarPlayer({
        video: videoEl,
        mode: getAppMode(),
        onFirstFrame: () => {
          setVideoVisible(true);
          optsRef.current.pushLog("info", "avatar", "LocAvatar 首帧已渲染");
        },
        onError: (message) => optsRef.current.pushLog("warn", "avatar", `LocAvatar 播放器: ${message}`),
        onAutoplayBlocked: () => {
          optsRef.current.pushLog("warn", "web", "浏览器阻止自动播放：已降级静音播放，点击画面即可解锁声音");
        },
      });
      await player.start();
      playerRef.current = player;
      setVideoVisible(false);
    } catch (err) {
      pushLog("error", "web", `LocAvatar 播放器初始化失败: ${String(err)}`);
    }
  }, []);

  /**
   * Dual-stack LiveKit switch: keep the MSE player running until the SFU video track is live;
   * on failure leave the LiveKit session and keep playing over WS fMP4.
   */
  const handleLiveKitToken = useCallback((grant: LiveKitTokenGrant) => {
    const { getVideo, pushLog, sendControl } = optsRef.current;
    const videoEl = getVideo();
    if (!videoEl) {
      pushLog("warn", "web", "LiveKit token 已收到，但音视频元素未就绪");
      return;
    }
    void (async () => {
      const previous = livekitRef.current;
      const session = new LocAvatarLiveKitSession();
      try {
        await session.join(grant, {
          onStateChange: (state) => optsRef.current.pushLog("info", "web", `LiveKit: ${state}`),
          onError: (message) => optsRef.current.pushLog("warn", "web", `LiveKit 错误: ${message}`),
        });
        // Dual-stack switch: keep the MSE player running until the SFU video track is live.
        await session.waitForVideoTrack(6000);
        session.activateOn(videoEl);
        playerRef.current?.stop();
        playerRef.current = null;
        livekitRef.current = session;
        transportRef.current = "livekit";
        lastLkErrorRef.current = "";
        if (previous) void previous.leave();
        setVideoVisible(true);
        // Pause 0x40 fan-out for this WS now that LiveKit carries the media.
        sendControl({ type: "locavatar.media.mode", mode: "livekit" });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        lastLkErrorRef.current = message;
        pushLog("warn", "web", `LiveKit 接入失败，继续使用 WS fMP4: ${message}`);
        await session.leave().catch(() => {});
        transportRef.current = "ws";
        sendControl({ type: "locavatar.media.mode", mode: "ws" });
      }
    })();
  }, []);

  /** Collects current player/LiveKit diagnostics for gateway reporting. */
  const collectDiagnostics = useCallback((): LocAvatarClientDiagnostics | null => {
    const stats = playerRef.current?.getStats();
    const lkActive = Boolean(livekitRef.current?.active);
    const transport: "ws" | "livekit" = lkActive ? "livekit" : transportRef.current;
    if (!stats && !lkActive) return null;
    return {
      latencySec: stats?.latencySec ?? 0,
      bufferedSec: stats?.bufferedSec ?? 0,
      queueDepth: stats?.queueDepth ?? 0,
      appendedChunks: stats?.appendedChunks ?? 0,
      droppedChunks: stats?.droppedChunks ?? 0,
      seekCount: stats?.seekCount ?? 0,
      resetCount: stats?.resetCount ?? 0,
      autoplayBlocked: stats?.autoplayBlocked ?? false,
      transport,
      lastLivekitError: lastLkErrorRef.current || undefined,
    };
  }, []);

  // Report LocAvatar player diagnostics to the gateway every 5s (AdminConsole + /api/metrics).
  useEffect(() => {
    if (typeof setInterval !== "function") return;
    const timer = setInterval(() => {
      const { isLocAvatarBackend, sendControl } = optsRef.current;
      if (!isLocAvatarBackend()) return;
      const diagnostics = collectDiagnostics();
      if (!diagnostics) return;
      try {
        sendControl({ type: "diagnostics.locavatar", stats: diagnostics, ts: Date.now() });
      } catch {}
    }, 5000);
    return () => clearInterval(timer);
  }, [collectDiagnostics]);

  // Best-effort cleanup when the tab is closed/navigated away (MSE/livekit/mic must not leak).
  useEffect(() => {
    if (typeof window === "undefined") return;
    const cleanup = () => {
      try {
        optsRef.current.sendControl({ type: "session.stop" });
      } catch {}
      try {
        void livekitRef.current?.leave();
      } catch {}
      try {
        duckerRef.current?.dispose();
      } catch {}
    };
    window.addEventListener("beforeunload", cleanup);
    window.addEventListener("pagehide", cleanup);
    return () => {
      window.removeEventListener("beforeunload", cleanup);
      window.removeEventListener("pagehide", cleanup);
    };
  }, []);

  return {
    playerRef,
    livekitRef,
    duckerRef,
    transportRef,
    lastLkErrorRef,
    lastVoiceTsRef,
    videoVisible,
    setVideoVisible,
    startSession,
    stopPlayback,
    resetPlayback,
    disposePlayback,
    handleLiveKitToken,
    collectDiagnostics,
  };
}
