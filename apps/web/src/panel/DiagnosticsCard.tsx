import type { PersonaConfig, RenderMode } from "@momo/protocol";
import { Card } from "../ui/primitives";
import type { PanelAvatarServerInfo, PanelTelemetry } from "./types";

export interface DiagnosticsCardProps {
  telemetry: PanelTelemetry;
  activeMediaOutput: { deliveryLeadMs: number; speed: number; volumeDb: number };
  persona: PersonaConfig;
  renderMode: RenderMode;
  effectiveMode: string;
  avatarServer: PanelAvatarServerInfo;
  activeVideoSceneVer: number;
  mossSessionId: string;
  handleExportDiagnostics: () => void | Promise<void>;
}

export function DiagnosticsCard({
  telemetry,
  activeMediaOutput,
  persona,
  renderMode,
  effectiveMode,
  avatarServer,
  activeVideoSceneVer,
  mossSessionId,
  handleExportDiagnostics,
}: DiagnosticsCardProps) {
  return (
    <Card
      collapsible
      tone="amber"
      title={`诊断面板与性能遥测（RTT ${telemetry.mossRttMs || "--"}ms · 缓冲 ${telemetry.queuedMs}ms）`}
      actions={
        <button
          type="button"
          className="mini-btn"
          onClick={(e) => {
            e.preventDefault();
            void handleExportDiagnostics();
          }}
        >
          导出复测 JSON
        </button>
      }
    >
      <div className="metrics-grid">
        <div className="metric">
          <div className="metric-label">MOSS RTT</div>
          <div className="metric-val good">{telemetry.mossRttMs ? `${telemetry.mossRttMs}ms` : "--"}</div>
        </div>
        <div className="metric">
          <div className="metric-label">音频缓冲 / 句中见底</div>
          <div className={`metric-val ${telemetry.underrunCount > 0 ? "warn" : "good"}`}>
            {telemetry.queuedMs}ms / {telemetry.underrunCount}次
          </div>
        </div>
        <div className="metric">
          <div className="metric-label">插话 / 服务端停 / 故障</div>
          <div className={`metric-val ${telemetry.playbackErrorCount > 0 ? "warn" : "good"}`}>
            {telemetry.bargeInCount} / {telemetry.serverStopCount} / {telemetry.playbackErrorCount}
          </div>
        </div>
        <div className="metric">
          <div className="metric-label">1.1 预发 / 语速</div>
          <div className="metric-val good">
            {activeMediaOutput.deliveryLeadMs || persona.deliveryLeadMs || 0}ms /{" "}
            {(activeMediaOutput.speed || persona.speechSpeed || 1).toFixed(1)}x
          </div>
        </div>
        <div className="metric">
          <div className="metric-label">渲染模式 / 实际路由</div>
          <div className="metric-val">
            {renderMode} / {telemetry.activeTurnMode || effectiveMode}
          </div>
        </div>
        <div className="metric">
          <div className="metric-label">GPU 推理 / 分片间隔</div>
          <div className={`metric-val ${telemetry.chunkGapMs > 600 ? "warn" : "good"}`}>
            {telemetry.avatarInferMs ? `${telemetry.avatarInferMs}ms` : "--"} /{" "}
            {telemetry.chunkGapMs ? `${telemetry.chunkGapMs}ms` : "--"}
          </div>
        </div>
        <div className="metric">
          <div className="metric-label">绑定角色 / GPU 分片</div>
          <div className="metric-val">
            {avatarServer.boundImageHash ? `#${avatarServer.boundImageHash.slice(0, 6)}` : "未绑定"} /{" "}
            {telemetry.activeTurnGpuChunks}
          </div>
        </div>
        <div className="metric">
          <div className="metric-label">视觉版本 / 会话</div>
          <div className="metric-val">
            {activeVideoSceneVer ? `v${activeVideoSceneVer}` : "--"} / {mossSessionId ? mossSessionId.slice(0, 6) : "待机"}
          </div>
        </div>
      </div>
    </Card>
  );
}
