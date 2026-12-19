import type { AppMode, RenderMode, ViduSessionStatus } from "@momo/protocol";
import { Icon } from "../ui/Icon";

export interface StageDockProps {
  appMode: AppMode;
  isLive: boolean;
  isBusy: boolean;
  renderMode: RenderMode;
  isLocAvatar: boolean;
  viduPhase: ViduSessionStatus["phase"];
  gwConnected: boolean;
  hasMossKey: boolean;
  hasViduKey: boolean;
  hasLocAvatar: boolean;
  micMuted: boolean;
  screenActive: boolean;
  cameraActive: boolean;
  onConnect: (mode?: RenderMode) => void | Promise<void>;
  onHangup: () => void;
  onToggleMic: () => void;
  onToggleVideo: (kind: "screen" | "camera") => void;
  onPipelineSelfTest: () => void;
  vuLevel: (level: number) => string;
}

export function StageDock({
  appMode,
  isLive,
  isBusy,
  renderMode,
  isLocAvatar,
  viduPhase,
  gwConnected,
  hasMossKey,
  hasViduKey,
  hasLocAvatar,
  micMuted,
  screenActive,
  cameraActive,
  onConnect,
  onHangup,
  onToggleMic,
  onToggleVideo,
  onPipelineSelfTest,
  vuLevel,
}: StageDockProps) {
  const viduStarting = isBusy && (viduPhase === "creating" || viduPhase === "connecting");
  const voiceStarting = isBusy && renderMode === "voice";
  const toolsDisabledHint = isLive ? undefined : "接通通话或开始直播后可用";

  return (
    <div className="call-dock">
      {!isLive && viduPhase !== "live" ? (
        appMode === "live" ? (
          <>
            {isLocAvatar ? (
              <button
                type="button"
                className="dock-btn primary"
                disabled={!gwConnected || isBusy || !hasLocAvatar}
                onClick={() => void onConnect()}
                title="启动 LocAvatar 直播（Vidu S3 数字人内核 · fMP4 输出 · AI 合成内容）"
              >
                {isBusy ? "连接 LocAvatar 数字人…" : "开始直播 · LocAvatar（Vidu S3）"}
              </button>
            ) : renderMode === "voice" ? (
              <button
                type="button"
                className="dock-btn primary"
                disabled={!gwConnected || isBusy || !hasMossKey}
                onClick={() => void onConnect("voice")}
                title="仅语音彩排：不启动微度会话，不计费"
              >
                <Icon name="mic" size={14} />
                {voiceStarting ? "连接彩排…" : "开始语音彩排（不计费）"}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="dock-btn primary"
                  disabled={!gwConnected || isBusy || !hasMossKey || !hasViduKey}
                  onClick={() => void onConnect("vidu")}
                  title="正式启动微度 Vidu 实时主播视频与动作（按秒计费，下播自动核验停表）"
                >
                  <Icon name="play" size={14} />
                  {viduStarting ? "连接微度数字人…" : "开始直播 · 微度 Vidu（按秒计费）"}
                </button>
                <button
                  type="button"
                  className="dock-btn"
                  disabled={!gwConnected || isBusy || !hasMossKey}
                  onClick={() => void onConnect("voice")}
                  title="改用纯语音彩排：不启动微度会话，不计费"
                >
                  {voiceStarting ? "连接彩排…" : "改用语音彩排"}
                </button>
              </>
            )}
          </>
        ) : (
          // 1V1 standby: the primary call CTA lives inside phone-standby-card; the dock keeps tools only.
          <span className="dock-hint">
            {isBusy ? "正在呼叫…" : "在画面内点击「拨通」即可开始 1V1 通话"}
          </span>
        )
      ) : (
        <button type="button" className="dock-btn danger" onClick={onHangup}>
          <Icon name="stop" size={13} />
          {viduPhase === "live" ? "下播并停表" : appMode === "live" ? "结束直播" : "挂断"}
        </button>
      )}

      <button
        type="button"
        className={`dock-btn ${micMuted ? "active" : ""}`}
        disabled={!isLive}
        onClick={onToggleMic}
        title={toolsDisabledHint ?? (micMuted ? "取消静音" : "静音麦克风")}
      >
        <Icon name={micMuted ? "micOff" : "mic"} size={14} />
        {micMuted ? "已静音" : "麦克风"}
        <span className="vu-bars">
          <span style={{ height: vuLevel(0.6) }} />
          <span style={{ height: vuLevel(1.0) }} />
          <span style={{ height: vuLevel(0.75) }} />
        </span>
      </button>

      <button
        type="button"
        className={`dock-btn ${screenActive ? "active" : ""}`}
        disabled={!isLive}
        onClick={() => onToggleVideo("screen")}
        title={toolsDisabledHint ?? "共享屏幕看题/看画"}
      >
        <Icon name="screen" size={14} />
        {screenActive ? "停止看屏" : "共享屏幕"}
      </button>

      <button
        type="button"
        className={`dock-btn ${cameraActive ? "active" : ""}`}
        disabled={!isLive}
        onClick={() => onToggleVideo("camera")}
        title={toolsDisabledHint ?? "开启前置摄像头"}
      >
        <Icon name="camera" size={14} />
        {cameraActive ? "关闭镜头" : "摄像头"}
      </button>

      {((appMode === "1v1" && renderMode === "avatar") || appMode === "live") && (
        <button
          type="button"
          className="dock-btn"
          disabled={!gwConnected}
          onClick={onPipelineSelfTest}
          title="发送 2.4s 测试音，验证音频与数字人口型渲染链路是否通畅"
        >
          <Icon name="refresh" size={14} />
          {appMode === "1v1" ? "测口型链路" : "测音画链路"}
        </button>
      )}
    </div>
  );
}
