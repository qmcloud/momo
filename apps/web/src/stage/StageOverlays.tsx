import type { RefObject } from "react";
import type { AppMode, ViduSessionStatus } from "@momo/protocol";
import { Icon } from "../ui/Icon";

export interface StageOverlaysProps {
  appMode: AppMode;
  isLocAvatar: boolean;
  showDouyinAiBadge: boolean;
  broadcastMode: boolean;
  broadcastShowHud: boolean;
  viduWarmingUp: boolean;
  viduPhase: ViduSessionStatus["phase"];
  viduWarmupSec: number;
  waitingTimeout: boolean;
  lastError: string;
  showViduVideo: boolean;
  firstFrameRendered: boolean;
  needsAudioClick: boolean;
  viduVideoVisible: boolean;
  onResubscribe: () => void;
  onHangup: () => void;
  onUnmuteClick: () => void;
  screenActive: boolean;
  cameraActive: boolean;
  cleanMode: boolean;
  pipVideoRef: RefObject<HTMLVideoElement | null>;
  activeVideoSceneVer: number;
  activeVideoFrameHash: string;
  onRefreshVisionFrame: () => void;
  userSubtitle: string;
  aiSubtitle: string;
}

export function StageOverlays({
  appMode,
  isLocAvatar,
  showDouyinAiBadge,
  broadcastMode,
  broadcastShowHud,
  viduWarmingUp,
  viduPhase,
  viduWarmupSec,
  waitingTimeout,
  lastError,
  showViduVideo,
  firstFrameRendered,
  needsAudioClick,
  viduVideoVisible,
  onResubscribe,
  onHangup,
  onUnmuteClick,
  screenActive,
  cameraActive,
  cleanMode,
  pipVideoRef,
  activeVideoSceneVer,
  activeVideoFrameHash,
  onRefreshVisionFrame,
  userSubtitle,
  aiSubtitle,
}: StageOverlaysProps) {
  const showComplianceBadge = appMode === "live" && showDouyinAiBadge;
  const showDemoHudPill = appMode === "live" && broadcastShowHud && !broadcastMode;

  return (
    <>
      {isLocAvatar && (
        <div
          className="locavatar-attribution"
          title="AI 合成内容 · LocAvatar 数字人内核（Vidu S3 Community License 要求保留署名与 AI 标识）"
        >
          Vidu S3 · AI 合成
        </div>
      )}

      {/* SLIM NON-BLOCKING BOTTOM STATUS LINE (never blocks host face/torso!) */}
      {viduWarmingUp && !waitingTimeout && !lastError && (
        <div className="vidu-slim-status">
          <span className="vidu-slim-dot" />
          <span>
            {viduPhase === "creating"
              ? "微度云端启动中"
              : viduPhase === "connecting"
              ? "音视频频道握手中"
              : "主播高清画面渲染中"}
            {` · ${viduWarmupSec}s`}
          </span>
        </div>
      )}

      {(waitingTimeout || Boolean(lastError)) && showViduVideo && !firstFrameRendered && (
        <div className="vidu-slim-status error">
          <span>{lastError ? `连接异常：${lastError.slice(0, 34)}` : "等待首帧超时，可重订或下播"}</span>
          <button type="button" className="vidu-slim-btn" onClick={onResubscribe}>
            重订
          </button>
          <button type="button" className="vidu-slim-btn danger" onClick={onHangup}>
            下播
          </button>
        </div>
      )}

      {/* EDGE AUDIO UNMUTE PILL (only shown if AliRTC fires real remoteAudioAutoPlayFail!) */}
      {needsAudioClick && viduVideoVisible && (
        <button
          type="button"
          className="vidu-sound-hint"
          onClick={onUnmuteClick}
          title="点击开启微度远端原声"
        >
          <Icon name="volume" size={13} /> 点此开声
        </button>
      )}

      {/* Corner compliance badge + demo HUD marker (never overlaps the anchor capsule) */}
      {(showComplianceBadge || showDemoHudPill) && (
        <div className="stage-corner-tl">
          {showComplianceBadge && (
            <div
              className="douyin-ai-compliance-badge"
              title="抖音直播规范要求：AI 虚拟人直播需显著声明 AI 合成内容"
            >
              AI 合成内容 · 虚拟数字人直播
            </div>
          )}
          {showDemoHudPill && (
            <span className="demo-hud-pill" title="关注 / 在线人数 / 弹幕 / 送礼 / 点赞 均为本地演示数据">
              演示 HUD
            </span>
          )}
        </div>
      )}

      <div className="pip-wrap" style={{ display: screenActive || cameraActive ? "block" : "none" }}>
        <video ref={pipVideoRef} className="pip-video" playsInline muted />
        {!cleanMode && (screenActive || cameraActive) && (
          <div className="pip-hud">
            <span>
              {screenActive ? "看屏" : "镜头"} · v{activeVideoSceneVer || 1}
              {activeVideoFrameHash ? ` · #${activeVideoFrameHash.slice(0, 4)}` : ""}
            </span>
            <button
              type="button"
              className="pip-refresh-btn"
              onClick={onRefreshVisionFrame}
              title="立即向 MOSS-Live 推送当前画面的最新关键帧"
            >
              <Icon name="camera" size={12} /> 同步帧
            </button>
          </div>
        )}
      </div>

      {appMode === "1v1" && (userSubtitle || aiSubtitle) && (
        <div className="subtitle-overlay in-phone">
          {userSubtitle && <div className="sub-line user">{userSubtitle}</div>}
          {aiSubtitle && <div className="sub-line ai">{aiSubtitle}</div>}
        </div>
      )}
    </>
  );
}

export function hasCornerTag(appMode: AppMode, showDouyinAiBadge: boolean, broadcastShowHud: boolean, broadcastMode: boolean): boolean {
  if (appMode !== "live") return false;
  return Boolean(showDouyinAiBadge || (broadcastShowHud && !broadcastMode));
}
