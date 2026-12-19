import { Icon } from "../ui/Icon";

export interface PhoneStageProps {
  personaName: string;
  phoneSubtitle: string;
  currentAvatarUrl: string;
  isLocAvatar: boolean;
  isLive: boolean;
  connecting: boolean;
  cleanMode: boolean;
  onExitCleanMode: () => void;
  dialSubText: string;
  onHangup: () => void;
  voiceLabel: string;
  callDisabled: boolean;
  callCtaLabel: string;
  onConnect: () => void;
  micMuted: boolean;
  onToggleMic: () => void;
  screenActive: boolean;
  cameraActive: boolean;
  onToggleVideo: (kind: "screen" | "camera") => void;
}

export function PhoneStage({
  personaName,
  phoneSubtitle,
  currentAvatarUrl,
  isLocAvatar,
  isLive,
  connecting,
  cleanMode,
  onExitCleanMode,
  dialSubText,
  onHangup,
  voiceLabel,
  callDisabled,
  callCtaLabel,
  onConnect,
  micMuted,
  onToggleMic,
  screenActive,
  cameraActive,
  onToggleVideo,
}: PhoneStageProps) {
  return (
    <>
      <div className="phone-top-hud">
        <div className="phone-caller-badge">
          <span className={`phone-dot ${isLive ? "live" : connecting ? "ringing" : ""}`} />
          <div className="phone-caller-meta">
            <strong>{personaName}</strong>
            <span>{phoneSubtitle}</span>
          </div>
        </div>
        {cleanMode && (
          <button type="button" className="phone-mini-settings" onClick={onExitCleanMode}>
            <Icon name="settings" size={13} />
            控制台
          </button>
        )}
      </div>

      {connecting && (
        <div className="phone-dialing-overlay">
          <div className="dial-pulse-wrap">
            <span className="dial-ring" />
            <span className="dial-ring r2" />
            <img src={currentAvatarUrl} alt={personaName} className="dial-avatar" />
          </div>
          <div className="dial-title">正在呼叫 {personaName}…</div>
          <div className="dial-sub">{dialSubText}</div>
          <button
            type="button"
            className="phone-circle-btn hangup"
            onClick={onHangup}
            title="取消呼叫"
            aria-label="取消呼叫"
          >
            <Icon name="x" size={18} />
          </button>
        </div>
      )}

      {!isLive && !connecting && (
        <div className="phone-standby-card">
          <div className="phone-standby-info">
            <strong>{personaName}</strong>
            <span>{voiceLabel}</span>
          </div>
          <button
            type="button"
            className="phone-call-cta"
            disabled={callDisabled}
            onClick={onConnect}
            title={callDisabled ? "网关未连接或密钥未配置，暂时无法拨通" : "拨通后开始全双工对话"}
          >
            <Icon name="phone" size={16} />
            <span>{callCtaLabel}</span>
          </button>
        </div>
      )}

      {isLive && (
        <div className="phone-incall-bar">
          <button
            type="button"
            className={`phone-circle-btn ${micMuted ? "muted" : ""}`}
            onClick={onToggleMic}
            title={micMuted ? "取消静音" : "静音"}
            aria-label={micMuted ? "取消静音" : "静音"}
          >
            <Icon name={micMuted ? "micOff" : "mic"} size={18} />
            <small>{micMuted ? "已静音" : "麦克风"}</small>
          </button>
          {!isLocAvatar && (
            <>
              <button
                type="button"
                className={`phone-circle-btn ${screenActive ? "on" : ""}`}
                onClick={() => onToggleVideo("screen")}
                title="共享屏幕看题/看画"
                aria-label="共享屏幕"
              >
                <Icon name="screen" size={18} />
                <small>{screenActive ? "停看屏" : "共享屏"}</small>
              </button>
              <button
                type="button"
                className={`phone-circle-btn ${cameraActive ? "on" : ""}`}
                onClick={() => onToggleVideo("camera")}
                title="开启前置摄像头"
                aria-label="摄像头"
              >
                <Icon name="camera" size={18} />
                <small>{cameraActive ? "关镜头" : "摄像头"}</small>
              </button>
            </>
          )}
          <button
            type="button"
            className="phone-circle-btn hangup"
            onClick={onHangup}
            title="挂断电话"
            aria-label="挂断电话"
          >
            <Icon name="phoneOff" size={18} />
            <small>挂断</small>
          </button>
        </div>
      )}
    </>
  );
}
