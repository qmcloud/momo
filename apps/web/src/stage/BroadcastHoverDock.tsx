export interface BroadcastHoverDockProps {
  fit: "9x16" | "fill";
  onToggleFit: () => void;
  onOpenAdmin: () => void;
  onExit: () => void;
}

export function BroadcastHoverDock({ fit, onToggleFit, onOpenAdmin, onExit }: BroadcastHoverDockProps) {
  return (
    <div className="broadcast-hover-zone">
      <div className="broadcast-hover-dock">
        <button
          type="button"
          className="mini-btn"
          onClick={onToggleFit}
          title="切换 9:16 标准竖屏比例 / 铺满当前采集窗口（零黑边）"
        >
          {fit === "9x16" ? "铺满窗口" : "9:16 竖屏"}
        </button>
        <button type="button" className="mini-btn" onClick={onOpenAdmin} title="新标签页打开 /admin 导播后台">
          导播后台
        </button>
        <button
          type="button"
          className="mini-btn primary"
          onClick={onExit}
          title="退出纯净输出并返回完整控制台（快捷键 Esc）"
        >
          返回控制台 (Esc)
        </button>
      </div>
    </div>
  );
}
