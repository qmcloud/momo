import type { AppMode } from "@momo/protocol";
import { Icon } from "../ui/Icon";
import { StatusPill, type StatusTone } from "../ui/primitives";

export interface StudioTopbarProps {
  appMode: AppMode;
  onSwitchAppMode: (mode: AppMode) => void;
  statusTone: StatusTone;
  statusShort: string;
  statusDetail: string;
  cleanMode: boolean;
  onToggleCleanMode: () => void;
  onEnterPureBroadcast: () => void;
  onOpenAdmin: () => void;
}

export function StudioTopbar({
  appMode,
  onSwitchAppMode,
  statusTone,
  statusShort,
  statusDetail,
  cleanMode,
  onToggleCleanMode,
  onEnterPureBroadcast,
  onOpenAdmin,
}: StudioTopbarProps) {
  return (
    <div className="stage-topbar">
      <div className="brand">
        <div className="mode-pill-group">
          <button
            type="button"
            className={`mode-pill ${appMode === "1v1" ? "active" : ""}`}
            onClick={() => onSwitchAppMode("1v1")}
            title="个人 1V1 全双工陪伴：私有 GPU 实时数字人或纯语音直连，不启动微度"
          >
            个人 1v1
          </button>
          <button
            type="button"
            className={`mode-pill ${appMode === "live" ? "active" : ""}`}
            onClick={() => onSwitchAppMode("live")}
            title="直播间模式：主播预览不计费，可一键开启微度视频直播或语音彩排"
          >
            直播间
          </button>
        </div>
        <StatusPill tone={statusTone} title={statusDetail}>
          {statusShort}
        </StatusPill>
      </div>

      <div className="topbar-right">
        <button
          type="button"
          className="icon-toggle"
          onClick={onToggleCleanMode}
          aria-label={cleanMode ? "展开控制台" : "全屏沉浸"}
          title={cleanMode ? "展开右侧控制台" : "隐藏右侧控制台，进入全屏沉浸"}
        >
          <Icon name={cleanMode ? "settings" : "eye"} size={14} />
          <span className="icon-toggle-label">{cleanMode ? "展开控制台" : "全屏沉浸"}</span>
        </button>
        {appMode === "live" && (
          <>
            <button
              type="button"
              className="icon-toggle"
              onClick={onEnterPureBroadcast}
              aria-label="纯净输出"
              title="保持当前直播会话进入纯净 9:16 输出；按 Esc 或悬停右下角可返回"
            >
              <Icon name="broadcast" size={14} />
              <span className="icon-toggle-label">纯净输出</span>
            </button>
            <button
              type="button"
              className="icon-toggle"
              onClick={onOpenAdmin}
              aria-label="导播后台"
              title="新标签页打开 /admin 导播后台，不打断纯净画面"
            >
              <Icon name="sliders" size={14} />
              <span className="icon-toggle-label">导播后台</span>
            </button>
          </>
        )}
      </div>
    </div>
  );
}
