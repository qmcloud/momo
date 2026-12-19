import type { Dispatch, SetStateAction } from "react";
import type { PersonaConfig } from "@momo/protocol";
import { Card } from "../ui/primitives";
import type { PanelChatTurn, PanelLogEntry, PanelScenePreset } from "./types";

export interface PersonaPanelProps {
  persona: PersonaConfig;
  setPersona: Dispatch<SetStateAction<PersonaConfig>>;
  isLive: boolean;
  sendControl: (msg: { type: "session.update"; config: PersonaConfig }) => void;
  scenes: PanelScenePreset[];
  activeSceneKey: string;
  applyScenePreset: (preset: PanelScenePreset) => void;
  chatHistory: PanelChatTurn[];
  setChatHistory: Dispatch<SetStateAction<PanelChatTurn[]>>;
  logs: PanelLogEntry[];
  setLogs: Dispatch<SetStateAction<PanelLogEntry[]>>;
}

export function PersonaPanel({
  persona,
  setPersona,
  isLive,
  sendControl,
  scenes,
  activeSceneKey,
  applyScenePreset,
  chatHistory,
  setChatHistory,
  logs,
  setLogs,
}: PersonaPanelProps) {
  return (
    <>
      <Card
        tone="indigo"
        title="人设与接话策略"
        actions={
          <button
            type="button"
            className="mini-btn accent"
            onClick={() => sendControl({ type: "session.update", config: persona })}
            disabled={!isLive}
          >
            热更新
          </button>
        }
      >
        <div className="preset-row">
          {scenes.map((p) => (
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

        <div className="field">
          <label>人设 Prompt（{persona.name}）</label>
          <textarea value={persona.prompt} onChange={(e) => setPersona({ ...persona, prompt: e.target.value })} />
        </div>

        <div className="field">
          <label>会话指令 (instructions)</label>
          <textarea
            value={persona.instructions}
            onChange={(e) => setPersona({ ...persona, instructions: e.target.value })}
          />
        </div>

        <div className="field">
          <label>场景接话描述 (scenario.description)</label>
          <input
            type="text"
            value={persona.scenarioDescription ?? ""}
            onChange={(e) => setPersona({ ...persona, scenarioDescription: e.target.value })}
            placeholder="例如：晚间直播间坐播，允许连麦插话与读弹幕…"
          />
        </div>
      </Card>

      <Card
        tone="cyan"
        title="实时对话记录"
        actions={
          <button type="button" className="mini-btn" onClick={() => setChatHistory([])}>
            清空
          </button>
        }
      >
        <div className="chat-history">
          {chatHistory.length === 0 && (
            <div className="chat-bubble sys">开始通话后，这里会实时显示双工转写、待机唤醒与打断节点</div>
          )}
          {chatHistory.map((c) => (
            <div key={c.id} className={`chat-bubble ${c.role}`}>
              {c.text}
            </div>
          ))}
        </div>
      </Card>

      <Card
        tone="amber"
        title="协议与系统日志"
        actions={
          <button type="button" className="mini-btn" onClick={() => setLogs([])}>
            清空
          </button>
        }
      >
        <div className="log-box">
          {logs.length === 0 && <div className="log-item info">暂无日志</div>}
          {logs.map((l, i) => (
            <div key={i} className={`log-item ${l.level}`}>
              [{new Date(l.ts).toLocaleTimeString()}] [{l.source}] {l.message}
            </div>
          ))}
        </div>
      </Card>
    </>
  );
}
