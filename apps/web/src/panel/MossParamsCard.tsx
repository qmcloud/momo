import type { Dispatch, SetStateAction } from "react";
import type { PersonaConfig, ReplyLanguage, ScenarioPreset } from "@momo/protocol";
import { Card, Checkbox } from "../ui/primitives";
import type { PanelVoiceDesignTemplate, PanelVoiceOption } from "./types";

export interface MossParamsCardProps {
  persona: PersonaConfig;
  setPersona: Dispatch<SetStateAction<PersonaConfig>>;
  isLive: boolean;
  isLocAvatar: boolean;
  hasMossKey: boolean;
  handleApplyMoss11Live: () => void;
  voiceOptions: PanelVoiceOption[];
  handleVoiceChange: (voiceId: string) => void;
  currentVoiceObj: { name?: string; category?: string } | null | undefined;
  voiceDesignOpen: boolean;
  setVoiceDesignOpen: Dispatch<SetStateAction<boolean>>;
  voiceDesignName: string;
  setVoiceDesignName: (value: string) => void;
  voiceDesignPrompt: string;
  setVoiceDesignPrompt: (value: string) => void;
  voiceDesignBusy: boolean;
  voiceDesignMsg: string;
  voiceDesignPreviewUrl: string;
  handleDesignCustomVoice: () => void | Promise<void>;
  voiceDesignTemplates: PanelVoiceDesignTemplate[];
  standbySelectValue: string;
  handleStandbyPresetChange: (value: string) => void;
  localDuckEnabled: boolean;
  onToggleLocalDuck: (next: boolean) => void;
}

export function MossParamsCard({
  persona,
  setPersona,
  isLive,
  isLocAvatar,
  hasMossKey,
  handleApplyMoss11Live,
  voiceOptions,
  handleVoiceChange,
  currentVoiceObj,
  voiceDesignOpen,
  setVoiceDesignOpen,
  voiceDesignName,
  setVoiceDesignName,
  voiceDesignPrompt,
  setVoiceDesignPrompt,
  voiceDesignBusy,
  voiceDesignMsg,
  voiceDesignPreviewUrl,
  handleDesignCustomVoice,
  voiceDesignTemplates,
  standbySelectValue,
  handleStandbyPresetChange,
  localDuckEnabled,
  onToggleLocalDuck,
}: MossParamsCardProps) {
  return (
    <Card
      tone="violet"
      title="MOSS-Live 1.1 引擎与流控"
      actions={
        <button
          type="button"
          className="mini-btn accent"
          disabled={!isLive}
          onClick={handleApplyMoss11Live}
          title="通话中实时下发 session.update + media.output.configure"
        >
          热应用 1.1
        </button>
      }
    >
      <div className="row">
        <div className="field" style={{ flex: 1 }}>
          <label>模型版本</label>
          <select value={persona.model} onChange={(e) => setPersona({ ...persona, model: e.target.value })}>
            <option value="moss-live-1.1" title="moss-live-1.1">
              moss-live-1.1（推荐）
            </option>
            <option value="moss-live-1.1-2026-12-03" title="moss-live-1.1-2026-12-03">
              1.1 快照（12-03）
            </option>
            <option value="moss-live-1.0" title="moss-live-1.0">
              1.0（兼容映射）
            </option>
          </select>
        </div>
        <div className="field" style={{ flex: 1 }}>
          <label>音色（支持通话中热切）</label>
          <select value={persona.voiceName} onChange={(e) => handleVoiceChange(e.target.value)}>
            {voiceOptions.map((v) => (
              <option key={v.id} value={v.id}>
                {v.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      {!isLocAvatar && (
        <div className="voice-design-wrap">
          <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
            <span className="scene-desc">
              当前音色：{currentVoiceObj?.name || "暖暖"}（{currentVoiceObj?.category || "官方"}）
            </span>
            <button
              type="button"
              className={`mini-btn ${voiceDesignOpen ? "accent" : ""}`}
              onClick={() => setVoiceDesignOpen((v) => !v)}
            >
              {voiceDesignOpen ? "收起音色定制" : "AI 定制女声"}
            </button>
          </div>
          {voiceDesignOpen && (
            <div className="voice-design-box">
              <div className="preset-row">
                {voiceDesignTemplates.map((tpl) => (
                  <button
                    type="button"
                    key={tpl.label}
                    className="chip"
                    onClick={() => {
                      setVoiceDesignName(tpl.name);
                      setVoiceDesignPrompt(tpl.instruction);
                    }}
                  >
                    {tpl.label}
                  </button>
                ))}
              </div>
              <div className="row">
                <input
                  type="text"
                  style={{ width: "110px", flex: "none" }}
                  value={voiceDesignName}
                  onChange={(e) => setVoiceDesignName(e.target.value)}
                  placeholder="音色名称"
                  aria-label="音色名称"
                />
                <input
                  type="text"
                  value={voiceDesignPrompt}
                  onChange={(e) => setVoiceDesignPrompt(e.target.value)}
                  placeholder="描述想要的音色（如：性感慵懒微醺情感女主播）…"
                  aria-label="音色描述"
                />
              </div>
              <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
                <span className="scene-desc">{voiceDesignMsg || "由 MOSS-Voice-Design-2.0 生成专属声线并自动启用"}</span>
                <button
                  type="button"
                  className="mini-btn accent"
                  disabled={voiceDesignBusy || !hasMossKey || !voiceDesignPrompt.trim()}
                  onClick={() => void handleDesignCustomVoice()}
                >
                  {voiceDesignBusy ? "生成中…" : "生成并应用"}
                </button>
              </div>
              {voiceDesignPreviewUrl && (
                <audio controls src={voiceDesignPreviewUrl} style={{ width: "100%", height: "30px" }} />
              )}
            </div>
          )}
        </div>
      )}

      <details className="advanced-details">
        <summary>高级参数（MOSS 1.1 流控）</summary>
        <div className="advanced-body">
          <div className="row">
            <div className="field" style={{ flex: 1 }}>
              <label title="scenario">接话策略</label>
              <select
                value={persona.scenarioPreset ?? "normal"}
                onChange={(e) => setPersona({ ...persona, scenarioPreset: e.target.value as ScenarioPreset })}
              >
                <option value="eager" title="scenario=eager">
                  积极（讲题/直播）
                </option>
                <option value="normal" title="scenario=normal">
                  标准（日常连麦）
                </option>
                <option value="cautious" title="scenario=cautious">
                  谨慎（教学/代码）
                </option>
              </select>
            </div>
            <div className="field" style={{ flex: 1 }}>
              <label title="reply_language">回复语言</label>
              <select
                value={persona.replyLanguage ?? "zh"}
                onChange={(e) => setPersona({ ...persona, replyLanguage: e.target.value as ReplyLanguage })}
              >
                <option value="zh" title="zh">
                  中文
                </option>
                <option value="auto" title="auto">
                  自动跟随
                </option>
                <option value="en" title="en">
                  English
                </option>
                <option value="ja" title="ja">
                  日本語
                </option>
                <option value="ko" title="ko">
                  한국어
                </option>
              </select>
            </div>
          </div>

          <div className="row">
            <div className="field" style={{ flex: 1 }}>
              <label title="delivery_lead_ms">音频提前下发</label>
              <select
                value={String(persona.deliveryLeadMs ?? 1500)}
                onChange={(e) => setPersona({ ...persona, deliveryLeadMs: Number(e.target.value) })}
              >
                <option value="1500" title="delivery_lead_ms=1500">
                  1500ms 低延迟（推荐）
                </option>
                <option value="3000" title="delivery_lead_ms=3000">
                  3000ms 弱网平衡
                </option>
                <option value="4000" title="delivery_lead_ms=4000">
                  4000ms 防抖（推荐）
                </option>
                <option value="0" title="delivery_lead_ms=0">
                  0ms 服务端默认
                </option>
              </select>
            </div>
            <div className="field" style={{ flex: 1 }}>
              <label title="idle_timeout_s / wake_policy">智能待机（20% 费率）</label>
              <select value={standbySelectValue} onChange={(e) => handleStandbyPresetChange(e.target.value)}>
                <option value="off">关闭（立即活跃）</option>
                <option value="speech-15">15s 语音唤醒</option>
                <option value="vision-15">15s 视听唤醒</option>
                <option value="speech-30">30s 语音唤醒</option>
              </select>
            </div>
          </div>

          <div className="row">
            <div className="field" style={{ flex: 1 }}>
              <label>语速 {(persona.speechSpeed ?? 1.0).toFixed(2)}x</label>
              <input
                type="range"
                min="0.7"
                max="1.3"
                step="0.05"
                value={persona.speechSpeed ?? 1.0}
                onChange={(e) => setPersona({ ...persona, speechSpeed: Number(e.target.value) })}
              />
            </div>
            <div className="field" style={{ flex: 1 }}>
              <label title="interval_ms">看屏抽帧</label>
              <select
                value={String(persona.videoIntervalMs ?? 500)}
                onChange={(e) => setPersona({ ...persona, videoIntervalMs: Number(e.target.value) })}
              >
                <option value="300" title="interval_ms=300">
                  300ms 极速看屏
                </option>
                <option value="400" title="interval_ms=400">
                  400ms 高频看屏
                </option>
                <option value="500" title="interval_ms=500">
                  500ms 均衡（默认）
                </option>
                <option value="1000" title="interval_ms=1000">
                  1000ms 常规陪伴
                </option>
              </select>
            </div>
          </div>

          <div className="field">
            <label title="playback_ack_mode">播放回执流控</label>
            <select
              value={persona.playbackMode ?? "client"}
              onChange={(e) => setPersona({ ...persona, playbackMode: e.target.value as "client" | "server" })}
            >
              <option value="client" title="playback_mode=client">
                client 回执（推荐）
              </option>
              <option value="server" title="playback_mode=server">
                server 匀速供音
              </option>
            </select>
          </div>

          <Checkbox checked={localDuckEnabled} onChange={onToggleLocalDuck}>
            插话稳态压音：内置广电响度均衡，仅高于环境噪声与外放回声时轻压旧声
          </Checkbox>
        </div>
      </details>
    </Card>
  );
}
