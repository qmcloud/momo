import type { RenderMode } from "@momo/protocol";
import { Card, Checkbox, Segmented } from "../ui/primitives";

export interface RtmpCardProps {
  rtmpPushEngine: "vidu" | "local";
  setRtmpPushEngine: (engine: "vidu" | "local") => void;
  isViduLive: boolean;
  renderMode: RenderMode;
  rtmpEnvInfo: {
    hasEnvRtmp: boolean;
    maskedEnvUrl: string;
    ffmpegAvailable: boolean;
    preferredEncoder: string;
  };
  rtmpUseEnv: boolean;
  setRtmpUseEnv: (next: boolean) => void;
  viduRtmpUrl: string;
  setViduRtmpUrl: (value: string) => void;
  viduRtmpKey: string;
  setViduRtmpKey: (value: string) => void;
  showDouyinAiBadge: boolean;
  setShowDouyinAiBadge: (next: boolean) => void;
  localRtmpStatus: { phase: string; uptimeSec: number; message?: string };
  rtmpProbeState: { busy: boolean; ok?: boolean; message?: string };
  handleProbeRtmp: () => void | Promise<void>;
  handleToggleLocalRtmp: () => void | Promise<void>;
  handleCopyDouyinSnippet: () => void | Promise<void>;
  handleOpenStagePopup: () => void;
  handleCopyBroadcastUrl: () => void | Promise<void>;
}

export function RtmpCard({
  rtmpPushEngine,
  setRtmpPushEngine,
  isViduLive,
  renderMode,
  rtmpEnvInfo,
  rtmpUseEnv,
  setRtmpUseEnv,
  viduRtmpUrl,
  setViduRtmpUrl,
  viduRtmpKey,
  setViduRtmpKey,
  showDouyinAiBadge,
  setShowDouyinAiBadge,
  localRtmpStatus,
  rtmpProbeState,
  handleProbeRtmp,
  handleToggleLocalRtmp,
  handleCopyDouyinSnippet,
  handleOpenStagePopup,
  handleCopyBroadcastUrl,
}: RtmpCardProps) {
  const fieldsDisabled = rtmpPushEngine === "vidu" ? isViduLive : localRtmpStatus.phase === "live";
  return (
    <Card tone="orange" title="RTMP 推流与采集源">
      <Segmented<"vidu" | "local">
        value={rtmpPushEngine}
        onChange={setRtmpPushEngine}
        options={[
          {
            value: "vidu",
            label: "微度云端直推",
            disabled: isViduLive || localRtmpStatus.phase === "live" || renderMode !== "vidu",
            title: "由微度云端服务器直接推流到抖音 RTMP，不占本机 CPU",
          },
          {
            value: "local",
            label: rtmpEnvInfo.preferredEncoder === "h264_videotoolbox" ? "本机 FFmpeg（硬编）" : "本机 FFmpeg 直推",
            disabled: !rtmpEnvInfo.ffmpegAvailable,
            title: "由本机 FFmpeg 合成 9:16 画面+AI 标识后直推 RTMP（支持 4090 / 微度，随时启停）",
          },
        ]}
      />

      {rtmpEnvInfo.hasEnvRtmp && (
        <div style={{ marginBottom: 6 }}>
          <Checkbox checked={rtmpUseEnv} disabled={isViduLive || localRtmpStatus.phase === "live"} onChange={setRtmpUseEnv}>
            使用 .env 预设地址（{rtmpEnvInfo.maskedEnvUrl}）
          </Checkbox>
        </div>
      )}

      {!(rtmpUseEnv && rtmpEnvInfo.hasEnvRtmp) && (
        <>
          <div className="field" style={{ marginBottom: 6 }}>
            <label>推流服务器地址（可贴完整 URL，或仅贴服务器地址）</label>
            <input
              type="text"
              disabled={fieldsDisabled}
              value={viduRtmpUrl}
              onChange={(e) => setViduRtmpUrl(e.target.value)}
              placeholder="rtmp://push-rtmp-l11.douyincdn.com/stage/"
            />
          </div>
          <div className="field" style={{ marginBottom: 6 }}>
            <label>串流密钥 / Stream Key（抖音双栏格式直接粘贴，自动拼接防重斜杠）</label>
            <input
              type="password"
              disabled={fieldsDisabled}
              value={viduRtmpKey}
              onChange={(e) => setViduRtmpKey(e.target.value)}
              placeholder="stream-xxxx?expire=...&sign=...（完整 URL 时可留空）"
            />
          </div>
        </>
      )}

      <div style={{ marginBottom: 8 }}>
        <Checkbox checked={showDouyinAiBadge} onChange={setShowDouyinAiBadge}>
          画面左上角叠加「AI 合成内容 · 虚拟数字人直播」抖音合规角标
        </Checkbox>
      </div>

      <div className="rtmp-actions-row">
        <button
          type="button"
          className="mini-btn"
          disabled={rtmpProbeState.busy}
          onClick={() => void handleProbeRtmp()}
        >
          {rtmpProbeState.busy ? "探测中…" : "测连通"}
        </button>
        {rtmpPushEngine === "local" && (
          <button
            type="button"
            className={`mini-btn ${localRtmpStatus.phase === "live" ? "danger" : "primary"}`}
            onClick={() => void handleToggleLocalRtmp()}
          >
            {localRtmpStatus.phase === "live"
              ? `停止推流（${localRtmpStatus.uptimeSec}s）`
              : localRtmpStatus.phase === "starting"
              ? "连接中…"
              : "开始本机推流"}
          </button>
        )}
      </div>

      <div className="collect-entry-row">
        <span className="collect-entry-label">采集源与弹幕入口</span>
        <div className="card-actions-row">
          <button
            type="button"
            className="mini-btn primary"
            onClick={() => void handleCopyDouyinSnippet()}
            title="复制 v2 抖音弹幕转发器，贴到自己登录的 live.douyin.com 页面 F12 Console，完整捕获所有观众弹幕与礼物"
          >
            复制弹幕转发
          </button>
          <button
            type="button"
            className="mini-btn"
            onClick={handleOpenStagePopup}
            title="弹出标准 9:16 比例独立纯净源窗口，方便抖音直播伴侣直接「窗口捕获」零黑边"
          >
            9:16 伴侣窗
          </button>
          <button
            type="button"
            className="mini-btn"
            onClick={() => void handleCopyBroadcastUrl()}
            title="复制独立纯净播控路由 /stage URL，支持与 /admin 导播后台联动"
          >
            /stage 源
          </button>
        </div>
      </div>

      {rtmpProbeState.message && (
        <div className={`rtmp-status-line ${rtmpProbeState.ok ? "ok" : "err"}`}>{rtmpProbeState.message}</div>
      )}
      {localRtmpStatus.phase !== "idle" && localRtmpStatus.message && (
        <div className={`rtmp-status-line ${localRtmpStatus.phase === "error" ? "err" : "ok"}`}>
          {localRtmpStatus.message}
        </div>
      )}
    </Card>
  );
}
