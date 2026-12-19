import type { LocAvatarSessionStatus, RenderMode, ViduCreditsSummary, ViduModel, ViduResolution } from "@momo/protocol";
import { Card, Segmented } from "../ui/primitives";
import type { PanelViduCloudAvatar } from "./types";

export interface EngineCardProps {
  gwConnected: boolean;
  isLocAvatar: boolean;
  hasLocAvatar: boolean;
  locAvatarStatus: LocAvatarSessionStatus | null;
  renderMode: RenderMode;
  isLive: boolean;
  isViduLive: boolean;
  hasViduKey: boolean;
  handleRenderMode: (mode: RenderMode) => void;
  viduModel: ViduModel;
  setViduModel: (model: ViduModel) => void;
  viduResolution: ViduResolution;
  setViduResolution: (res: ViduResolution) => void;
  viduCredits: ViduCreditsSummary | null;
  refreshViduCredits: (forceRefresh?: boolean) => void;
  viduCloudStatus: "idle" | "loading" | "ready" | "error";
  viduCloudAvatars: PanelViduCloudAvatar[];
  selectedViduAvatarId: string;
  handleSelectViduCloudAvatar: (id: string) => void;
  currentAvatarUrl: string;
  selectedAvatar: string;
}

export function EngineCard({
  gwConnected,
  isLocAvatar,
  hasLocAvatar,
  locAvatarStatus,
  renderMode,
  isLive,
  isViduLive,
  hasViduKey,
  handleRenderMode,
  viduModel,
  setViduModel,
  viduResolution,
  setViduResolution,
  viduCredits,
  refreshViduCredits,
  viduCloudStatus,
  viduCloudAvatars,
  selectedViduAvatarId,
  handleSelectViduCloudAvatar,
  currentAvatarUrl,
  selectedAvatar,
}: EngineCardProps) {
  return (
    <Card
      tone="cyan"
      title={isLocAvatar ? "开播引擎 · LocAvatar 数字人内核" : "开播引擎 · 微度 Vidu"}
      actions={
        <span className={gwConnected ? "pill pill-live" : "pill pill-danger"}>{gwConnected ? "GW 在线" : "GW 断线"}</span>
      }
    >
      {isLocAvatar ? (
        <div className={`gpu-banner ${hasLocAvatar ? "real" : "down"}`}>
          <strong>
            {hasLocAvatar
              ? `LocAvatar 数字人直播内核已接入（${locAvatarStatus?.engine ? locAvatarStatus.engine.toUpperCase() : "VIDU"}）`
              : "网关未配置 LocAvatar Bridge"}
          </strong>
          <span>
            弹幕/口播经网关 LocAvatarHub 优先级队列（普通/高优插队）→ 内核 say() → 同一路 fMP4 扇出给 /stage 与 /admin；RTMP 由 GPU 侧 FFmpeg 直推。请保留 Vidu S3 署名与 AI 合成标识。
          </span>
        </div>
      ) : (
        <>
          <Segmented<RenderMode>
            value={renderMode === "voice" ? "voice" : "vidu"}
            onChange={handleRenderMode}
            options={[
              {
                value: "vidu",
                label: "微度 Vidu 直播（按秒计费）",
                disabled: isLive || isViduLive || !hasViduKey,
                title: "微度 Vidu 实时主播画面与动作（仅开播后按秒计费，自动设 4000ms 缓冲）",
              },
              {
                value: "voice",
                label: "纯语音彩排（不计费）",
                disabled: isLive || isViduLive,
                title: "直播纯语音彩排：不创建微度会话，不计费，1500ms 低延迟",
              },
            ]}
          />

          {renderMode === "vidu" ? (
            <div className={`gpu-banner ${hasViduKey ? "real" : "down"}`}>
              <div className="row" style={{ justifyContent: "space-between" }}>
                <strong>
                  {hasViduKey
                    ? `微度已就绪${viduCredits ? ` · 账户总余 ${viduCredits.totalRemain} 积分` : ""}`
                    : "未在 .env 中检测到 VIDU_API_KEY"}
                </strong>
                {hasViduKey && (
                  <button type="button" className="mini-btn" onClick={() => refreshViduCredits(true)}>
                    刷新余额与云端形象
                  </button>
                )}
              </div>
              <span>
                开播模型：{viduModel}
                {viduModel === "vidu-s3" ? ` (${viduResolution})` : ""}。不同模型/分辨率消耗以平台账单为准；仅点击「开始直播 · 微度 Vidu」后按秒计费，下播将核验平台终态 ended。
              </span>
              <div className="row">
                <div className="field" style={{ flex: 1 }}>
                  <label>微度模型</label>
                  <select
                    value={viduModel}
                    disabled={isViduLive}
                    onChange={(e) => setViduModel(e.target.value as ViduModel)}
                  >
                    <option value="vidu-s2">vidu-s2（组件版）</option>
                    <option value="vidu-s3">vidu-s3（720p/1080p）</option>
                  </select>
                </div>
                {viduModel === "vidu-s3" && (
                  <div className="field" style={{ flex: 1 }}>
                    <label>S3 分辨率</label>
                    <select
                      value={viduResolution}
                      disabled={isViduLive}
                      onChange={(e) => setViduResolution(e.target.value as ViduResolution)}
                    >
                      <option value="720p">720p（默认）</option>
                      <option value="1080p">1080p（高清）</option>
                    </select>
                  </div>
                )}
              </div>
              <div className="field">
                <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
                  <label>云端形象（官方托管 · 秒开免上传）</label>
                  <span className="scene-desc">
                    {viduCloudStatus === "loading"
                      ? "同步中…"
                      : viduCloudAvatars.length > 0
                      ? `已就绪 ${viduCloudAvatars.length} 个`
                      : viduCloudStatus === "error"
                      ? "拉取超时，可点上方刷新重试"
                      : "当前账号暂无云端托管形象"}
                  </span>
                </div>
                <select
                  value={selectedViduAvatarId}
                  disabled={isViduLive}
                  onChange={(e) => handleSelectViduCloudAvatar(e.target.value)}
                >
                  <option value="">使用本地人像图（{selectedAvatar}）</option>
                  {viduCloudAvatars.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name || a.id} · ID {a.id.slice(-6)}
                      {a.status ? ` (${a.status})` : ""}
                    </option>
                  ))}
                </select>
                {viduCloudAvatars.length > 0 && (
                  <div className="vidu-cloud-strip">
                    <button
                      type="button"
                      className={`vidu-cloud-chip ${selectedViduAvatarId === "" ? "active" : ""}`}
                      disabled={isViduLive}
                      aria-pressed={selectedViduAvatarId === ""}
                      onClick={() => handleSelectViduCloudAvatar("")}
                    >
                      <img src={currentAvatarUrl} alt="本地人像" />
                      <span>本地人像</span>
                    </button>
                    {viduCloudAvatars.map((a) => (
                      <button
                        key={a.id}
                        type="button"
                        className={`vidu-cloud-chip ${selectedViduAvatarId === a.id ? "active" : ""}`}
                        disabled={isViduLive}
                        aria-pressed={selectedViduAvatarId === a.id}
                        onClick={() => handleSelectViduCloudAvatar(a.id)}
                        title={`微度云端形象 ${a.id}（免上传秒开）`}
                      >
                        <img src={a.previewUrl || a.imageUri || currentAvatarUrl} alt={a.name || a.id} />
                        <span>{a.name || `#${a.id.slice(-4)}`}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="gpu-banner mock">
              <strong>当前为直播纯语音彩排（不计费）</strong>
              <span>可先测试弹幕、开场词、人设和讲题流程；正式开播时切回「微度 Vidu 直播（按秒计费）」。</span>
            </div>
          )}
        </>
      )}
    </Card>
  );
}
