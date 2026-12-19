import type { LocAvatarSessionStatus, RenderMode } from "@momo/protocol";
import { Card, Segmented } from "../ui/primitives";
import type { PanelAvatarServerInfo, PanelScenePreset } from "./types";

export interface SessionCardProps {
  gwConnected: boolean;
  statusDetail: string;
  isLocAvatar: boolean;
  hasLocAvatar: boolean;
  locAvatarStatus: LocAvatarSessionStatus | null;
  transport: "ws" | "livekit";
  hasLiveKit: boolean;
  renderMode: RenderMode;
  isLive: boolean;
  handleRenderMode: (mode: RenderMode) => void;
  avatarServer: PanelAvatarServerInfo;
  selectedAvatar: string;
  lastFallbackInfo: { reason: string; ts: number } | null;
  isMockGpu: boolean;
  avatarUrlInput: string;
  setAvatarUrlInput: (value: string) => void;
  connectAvatarUrl: (url: string) => void;
  handleRetryAvatarBind: () => void;
  formatFallbackReason: (reason?: string | null) => string;
  scenes: PanelScenePreset[];
  activeSceneKey: string;
  applyScenePreset: (preset: PanelScenePreset) => void;
}

export function SessionCard({
  gwConnected,
  statusDetail,
  isLocAvatar,
  hasLocAvatar,
  locAvatarStatus,
  transport,
  hasLiveKit,
  renderMode,
  isLive,
  handleRenderMode,
  avatarServer,
  selectedAvatar,
  lastFallbackInfo,
  isMockGpu,
  avatarUrlInput,
  setAvatarUrlInput,
  connectAvatarUrl,
  handleRetryAvatarBind,
  formatFallbackReason,
  scenes,
  activeSceneKey,
  applyScenePreset,
}: SessionCardProps) {
  return (
    <Card
      tone="indigo"
      title="个人 1V1 通话模式（私有 GPU / 纯语音）"
      actions={
        <span className={gwConnected ? "pill pill-live" : "pill pill-danger"}>{gwConnected ? "GW 在线" : "GW 断线"}</span>
      }
    >
      {statusDetail && <div className="scene-desc">{statusDetail}</div>}

      {isLocAvatar ? (
        <div className={`gpu-banner ${hasLocAvatar ? "real" : "down"}`}>
          <strong>
            {hasLocAvatar
              ? `LocAvatar 数字人内核已接入（${locAvatarStatus?.engine ? locAvatarStatus.engine.toUpperCase() : "VIDU"}）`
              : "网关未配置 LocAvatar Bridge"}
          </strong>
          <span>
            1V1 对话由 LocAvatar 内核（VAD → ASR → LLM → TTS → 数字人）端到端生成，画面经网关 fMP4 转发；
            {transport === "livekit" && hasLiveKit
              ? "当前实时传输走 LiveKit SFU。"
              : "当前实时传输走 WS fMP4（MSE 低延迟播放）。"}
            人设提示词将作为 LOCAVATAR_LLM system_prompt 下发。
          </span>
        </div>
      ) : (
        <>
          <Segmented<RenderMode>
            value={renderMode === "voice" ? "voice" : "avatar"}
            onChange={handleRenderMode}
            options={[
              {
                value: "avatar",
                label: "实时数字人",
                disabled: isLive,
                title: "私有 GPU（SoulX-FlashHead）驱动所选角色的实时口型与表情，绝不启动微度（4000ms 防抖缓冲）",
              },
              {
                value: "voice",
                label: "纯语音",
                disabled: isLive,
                title: "MOSS-Live 1.1 纯语音直连，静态形象无实时口型，不依赖 GPU（1500ms 低延迟打断）",
              },
            ]}
          />

          {renderMode === "avatar" ? (
            <>
              {!avatarServer.connected ? (
                <div className="gpu-banner down">
                  <strong>视频暂不可用（私有 GPU 渲染服务离线）</strong>
                  <span>
                    当前未连通 {avatarServer.url}。请确认云端 4090/5090 已开机并建立 SSH 隧道，然后点击「重连 GPU」；也可以先切「改用纯语音」继续交流。
                  </span>
                  <div className="row">
                    <button
                      type="button"
                      className="mini-btn accent"
                      onClick={() => connectAvatarUrl(avatarUrlInput)}
                    >
                      重连 GPU
                    </button>
                    <button
                      type="button"
                      className="mini-btn"
                      disabled={isLive}
                      onClick={() => handleRenderMode("voice")}
                    >
                      改用纯语音
                    </button>
                  </div>
                </div>
              ) : avatarServer.bindState === "error" ? (
                <div className="gpu-banner down">
                  <strong>角色绑定失败（{avatarServer.desiredAvatarId || selectedAvatar}）</strong>
                  <span>{avatarServer.bindError || "GPU 服务端绑定当前人像时出错，未绑定成功前不会使用旧角色出帧。"}</span>
                  <div className="row">
                    <button type="button" className="mini-btn accent" onClick={handleRetryAvatarBind}>
                      重试绑定当前角色
                    </button>
                    <button
                      type="button"
                      className="mini-btn"
                      disabled={isLive}
                      onClick={() => handleRenderMode("voice")}
                    >
                      改用纯语音
                    </button>
                  </div>
                </div>
              ) : avatarServer.bindState === "binding" ? (
                <div className="gpu-banner mock">
                  <strong>角色准备中 · 正在绑定 {avatarServer.desiredAvatarId || selectedAvatar}</strong>
                  <span>
                    设备：{avatarServer.gpu} ({avatarServer.backend} / {avatarServer.modelType})
                    {avatarServer.desiredImageHash ? ` · 摘要 #${avatarServer.desiredImageHash.slice(0, 8)}` : ""}。绑定完成后自动就绪；绑定中拨号会先以纯语音起答，避免错误角色出帧。
                  </span>
                </div>
              ) : lastFallbackInfo && isLive ? (
                <div className="gpu-banner down">
                  <strong>
                    本轮已降级为纯语音（{formatFallbackReason(lastFallbackInfo.reason)} ·{" "}
                    {new Date(lastFallbackInfo.ts).toLocaleTimeString()}）
                  </strong>
                  <span>
                    已自动丢弃迟到的旧视频分片，继续无缝播放声音；GPU 恢复并完成当前角色绑定后，将在下一话轮自动恢复实时口型。
                  </span>
                </div>
              ) : isMockGpu ? (
                <div className="gpu-banner mock">
                  <strong>本地 Mock 占位已连通（非真实 4090/5090）</strong>
                  <span>
                    已绑定 {avatarServer.boundAvatarId || selectedAvatar}
                    {avatarServer.boundImageHash ? ` (#${avatarServer.boundImageHash.slice(0, 6)})` : ""}，仅用于协议联调。真实口型请接入云端 GPU 隧道。
                  </span>
                </div>
              ) : (
                <div className="gpu-banner real">
                  <strong>
                    真实 GPU 已就绪 · {avatarServer.gpu} ({avatarServer.modelType.toUpperCase()} · {avatarServer.fps}fps)
                  </strong>
                  <span>
                    当前绑定角色：{avatarServer.boundAvatarId || selectedAvatar}
                    {avatarServer.boundImageHash ? ` (#${avatarServer.boundImageHash.slice(0, 8)})` : ""}
                    {avatarServer.rttMs !== undefined ? ` · 隧道 RTT ${avatarServer.rttMs}ms` : ""}。MOSS-Live 1.1 驱动口型，绝不调用微度。
                  </span>
                </div>
              )}

              <div className="row">
                <input
                  type="text"
                  value={avatarUrlInput}
                  onChange={(e) => setAvatarUrlInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && avatarUrlInput.trim()) {
                      connectAvatarUrl(avatarUrlInput);
                    }
                  }}
                  placeholder="ws://127.0.0.1:8790/ws"
                  aria-label="GPU 渲染服务地址"
                />
                <button
                  type="button"
                  className="mini-btn accent"
                  disabled={!gwConnected || !avatarUrlInput.trim()}
                  onClick={() => connectAvatarUrl(avatarUrlInput)}
                >
                  {avatarServer.connected ? "重连" : "连接 GPU"}
                </button>
              </div>
            </>
          ) : (
            <div className="gpu-banner real">
              <strong>MOSS-Live 1.1 纯语音直连（静态形象 · 无实时口型 · 不消耗微度）</strong>
              <span>
                保留共享屏幕、摄像头、实时字幕与人设切换；不依赖私有 GPU，优先保证说完更快出声、插话立即停声。需要实时口型请切回「实时数字人」。
              </span>
            </div>
          )}
        </>
      )}

      <div className="preset-row">
        {scenes
          .filter((p) => ["math_tutor", "swap_teacher", "girlfriend", "coder"].includes(p.key))
          .map((p) => (
            <button
              type="button"
              key={p.key}
              className={`chip ${activeSceneKey === p.key ? "active" : ""}`}
              onClick={() => applyScenePreset(p)}
            >
              {p.label}
            </button>
          ))}
      </div>
    </Card>
  );
}
