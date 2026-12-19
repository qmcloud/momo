import type { Dispatch, SetStateAction } from "react";
import type {
  DanmakuEvent,
  DanmakuType,
  LiveRoomStats,
  RenderMode,
  ViduActionQueueState,
  ViduCreditsSummary,
  ViduModel,
  ViduSessionStatus,
} from "@momo/protocol";
import { Card, Segmented } from "../ui/primitives";
import type {
  PanelQuickAction,
  PanelQuickBroadcastPreset,
  PanelSampleDanmaku,
  PanelScenePreset,
  PanelViduCloudAvatar,
} from "./types";

export interface LiveInteractPanelProps {
  // 1. 互动概览
  liveAtmosphereOn: boolean;
  setLiveAtmosphereOn: Dispatch<SetStateAction<boolean>>;
  handleRunLiveDemoSequence: () => void;
  liveStats: LiveRoomStats;
  idleChatterSec: number;
  handleIdleChatterChange: (sec: number) => void;

  // 2. 微度动作队列台
  viduStatus: ViduSessionStatus;
  viduModel: ViduModel;
  viduElapsedSec: number;
  formatElapsed: (sec: number) => string;
  viduRtcState: { presentedFrames: number };
  renderMode: RenderMode;
  viduCredits: ViduCreditsSummary | null;
  hasViduKey: boolean;
  isViduLive: boolean;
  isLive: boolean;
  handleRenderMode: (mode: RenderMode) => void;
  viduCloudStatus: "idle" | "loading" | "ready" | "error";
  viduCloudAvatars: PanelViduCloudAvatar[];
  refreshViduCredits: (forceRefresh?: boolean) => void;
  selectedViduAvatarId: string;
  handleSelectViduCloudAvatar: (id: string) => void;
  currentAvatarUrl: string;
  viduActions: ViduActionQueueState;
  viduQuickActions: PanelQuickAction[];
  handleViduAction: (text: string, priority?: "high" | "normal") => void;
  handleViduCancelQueuedActions: () => void;
  handleViduInterrupt: () => void;
  viduActionInput: string;
  setViduActionInput: (value: string) => void;

  // 3. 场景玩法
  scenes: PanelScenePreset[];
  activeSceneKey: string;
  applyScenePreset: (preset: PanelScenePreset) => void;

  // 4. 主播场控台
  quickBroadcastPresets: PanelQuickBroadcastPreset[];
  handleHostBroadcast: (mode: "speech" | "instructions", text: string, interrupt?: boolean) => void;
  hostBroadcastMode: "speech" | "instructions";
  setHostBroadcastMode: Dispatch<SetStateAction<"speech" | "instructions">>;
  hostBroadcastText: string;
  setHostBroadcastText: (value: string) => void;
  hostBroadcastInterrupt: boolean;
  setHostBroadcastInterrupt: (next: boolean) => void;
  handleCancelResponse: () => void;

  // 5. 弹幕池与外部桥接
  autoReplyDanmaku: boolean;
  handleToggleAutoDanmaku: () => void;
  showStageDanmaku: boolean;
  setShowStageDanmaku: Dispatch<SetStateAction<boolean>>;
  danmakuList: DanmakuEvent[];
  handleSendDanmaku: (override?: {
    user: string;
    content: string;
    danmakuType?: DanmakuType;
    gift?: string;
    count?: number;
    interrupt?: boolean;
    replyNow?: boolean;
  }) => void;
  sampleDanmaku: PanelSampleDanmaku[];
  dmUserInput: string;
  setDmUserInput: (value: string) => void;
  dmTypeInput: DanmakuType;
  setDmTypeInput: (value: DanmakuType) => void;
  dmTextInput: string;
  setDmTextInput: (value: string) => void;
  dmInterrupt: boolean;
  setDmInterrupt: (next: boolean) => void;
  liveWebhookUrl: string;
  copiedWebhook: boolean;
  handleCopyWebhookCurl: () => void;
}

export function LiveInteractPanel({
  liveAtmosphereOn,
  setLiveAtmosphereOn,
  handleRunLiveDemoSequence,
  liveStats,
  idleChatterSec,
  handleIdleChatterChange,
  viduStatus,
  viduModel,
  viduElapsedSec,
  formatElapsed,
  viduRtcState,
  renderMode,
  viduCredits,
  hasViduKey,
  isViduLive,
  isLive,
  handleRenderMode,
  viduCloudStatus,
  viduCloudAvatars,
  refreshViduCredits,
  selectedViduAvatarId,
  handleSelectViduCloudAvatar,
  currentAvatarUrl,
  viduActions,
  viduQuickActions,
  handleViduAction,
  handleViduCancelQueuedActions,
  handleViduInterrupt,
  viduActionInput,
  setViduActionInput,
  scenes,
  activeSceneKey,
  applyScenePreset,
  quickBroadcastPresets,
  handleHostBroadcast,
  hostBroadcastMode,
  setHostBroadcastMode,
  hostBroadcastText,
  setHostBroadcastText,
  hostBroadcastInterrupt,
  setHostBroadcastInterrupt,
  handleCancelResponse,
  autoReplyDanmaku,
  handleToggleAutoDanmaku,
  showStageDanmaku,
  setShowStageDanmaku,
  danmakuList,
  handleSendDanmaku,
  sampleDanmaku,
  dmUserInput,
  setDmUserInput,
  dmTypeInput,
  setDmTypeInput,
  dmTextInput,
  setDmTextInput,
  dmInterrupt,
  setDmInterrupt,
  liveWebhookUrl,
  copiedWebhook,
  handleCopyWebhookCurl,
}: LiveInteractPanelProps) {
  return (
    <>
      {/* 1. 互动概览 & 氛围模拟 */}
      <Card
        tone="cyan"
        title="直播互动概览 & 抖音氛围模拟"
        actions={
          <div className="card-actions-row">
            <button
              type="button"
              className={`mini-btn ${liveAtmosphereOn ? "accent" : ""}`}
              onClick={() => setLiveAtmosphereOn((v) => !v)}
              title="开启后定时模拟观众进场欢迎条、在线人数波动与点赞飘心特效"
            >
              {liveAtmosphereOn ? "氛围模拟中" : "氛围模拟"}
            </button>
            <button
              type="button"
              className="mini-btn accent"
              onClick={handleRunLiveDemoSequence}
              title="一键连续模拟观众打招呼、刷比心礼物（自动触发微度比心动作）与醒目留言 SC"
            >
              演示连招
            </button>
          </div>
        }
      >
        <div className="live-stats-grid">
          <div className="live-stat">
            <span className="live-stat-label">弹幕总数</span>
            <strong className="live-stat-val">{liveStats.totalDanmaku}</strong>
          </div>
          <div className="live-stat">
            <span className="live-stat-label">礼物连击</span>
            <strong className="live-stat-val warm">{liveStats.totalGiftCount}</strong>
          </div>
          <div className="live-stat">
            <span className="live-stat-label">动作联动</span>
            <strong className="live-stat-val accent">{liveStats.totalActions}</strong>
          </div>
          <div className="live-stat">
            <span className="live-stat-label">排队 / 暖场</span>
            <strong className="live-stat-val">
              {liveStats.pendingQueue} / {liveStats.totalIdleNudges}
            </strong>
          </div>
        </div>

        <div className="row" style={{ alignItems: "center", justifyContent: "space-between" }}>
          <span className="scene-desc">冷场自动暖场（静默无弹幕时自动自然接话互动）</span>
          <select
            style={{ width: "120px", flex: "none" }}
            value={String(idleChatterSec)}
            onChange={(e) => handleIdleChatterChange(Number(e.target.value))}
            aria-label="冷场自动暖场"
          >
            <option value="0">关闭</option>
            <option value="20">20 秒暖场</option>
            <option value="35">35 秒暖场</option>
            <option value="60">60 秒暖场</option>
          </select>
        </div>
      </Card>

      {/* 2. 微度动作队列台 */}
      <Card
        tone="violet"
        title="微度 Vidu 动作队列台（支持语音控动作）"
        actions={
          <span className="scene-desc">
            {viduStatus.phase === "live"
              ? `${viduStatus.model || viduModel} · ${formatElapsed(viduElapsedSec)}${
                  viduRtcState.presentedFrames > 0 ? ` · ${viduRtcState.presentedFrames} 帧` : ""
                }`
              : renderMode === "vidu"
              ? `就绪（${viduModel}${viduCredits ? ` · 余 ${viduCredits.totalRemain}` : ""}）`
              : "未切到微度"}
          </span>
        }
      >
        <span className="scene-desc">
          直播中直接对麦克风说「笑一个 / 点点头 / 挥挥手 / 比个心 / 点赞 / 鼓掌 / 做个飞吻」即可实时触发，无需手动点按钮。
        </span>

        {hasViduKey && renderMode === "vidu" && (
          <div className="vidu-cloud-inline">
            <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
              <span className="scene-desc">
                微度云端形象（官方托管免上传）：
                {viduCloudStatus === "loading"
                  ? " 同步中…"
                  : viduCloudAvatars.length > 0
                  ? ` 已加载 ${viduCloudAvatars.length} 个`
                  : " 未获取到，点右侧刷新"}
              </span>
              <button type="button" className="mini-btn" onClick={() => refreshViduCredits(true)}>
                刷新微度形象
              </button>
            </div>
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
          </div>
        )}

        {renderMode !== "vidu" && (
          <div className="row" style={{ justifyContent: "space-between" }}>
            <span className="scene-desc">直播间推荐开启微度 Vidu，支持挥手/比心等实时肢体动作与弹幕礼物自动联动。</span>
            <button
              type="button"
              className="mini-btn accent"
              disabled={isLive || !hasViduKey}
              onClick={() => handleRenderMode("vidu")}
            >
              切为微度直播
            </button>
          </div>
        )}

        {isViduLive && (viduActions.active || viduActions.queued.length > 0) && (
          <div className="action-queue-box">
            <div className="action-queue-row">
              <span className="aq-badge running">执行中</span>
              <span className="aq-text">{viduActions.active ? viduActions.active.text : "等待收尾"}</span>
            </div>
            {viduActions.queued.length > 0 && (
              <div className="action-queue-list">
                <span className="aq-badge queued">排队 {viduActions.queued.length}</span>
                {viduActions.queued.map((qa) => (
                  <span key={qa.id} className="aq-chip">
                    {qa.text.slice(0, 12)}
                  </span>
                ))}
              </div>
            )}
          </div>
        )}

        <div className="preset-row">
          {viduQuickActions.map((a) => (
            <button
              type="button"
              key={a.label}
              className="chip"
              disabled={!isViduLive}
              onClick={() => handleViduAction(a.text)}
            >
              {a.label}
            </button>
          ))}
        </div>

        <div className="row">
          <button
            type="button"
            className="mini-btn"
            style={{ flex: 1 }}
            disabled={!isViduLive || viduActions.queued.length === 0}
            onClick={handleViduCancelQueuedActions}
            title="只取消排队中的后续动作，让当前正在做的动作自然做完，不中断口型"
          >
            撤销后续动作{viduActions.queued.length > 0 ? ` (${viduActions.queued.length})` : ""}
          </button>
          <button
            type="button"
            className="mini-btn danger-outline"
            style={{ flex: 1 }}
            disabled={!isViduLive}
            onClick={handleViduInterrupt}
            title="直接向微度发 type=7 audio_interrupted 急停口型与全部动作队列"
          >
            急停口型与动作
          </button>
        </div>

        <div className="row">
          <input
            type="text"
            value={viduActionInput}
            onChange={(e) => setViduActionInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && isViduLive && viduActionInput.trim()) {
                handleViduAction(viduActionInput);
                setViduActionInput("");
              }
            }}
            placeholder="输入微度自然语言动作指令（如：戴上墨镜并比个耶）…"
          />
          <button
            type="button"
            className="mini-btn accent"
            disabled={!isViduLive || !viduActionInput.trim()}
            onClick={() => {
              handleViduAction(viduActionInput);
              setViduActionInput("");
            }}
          >
            入队执行
          </button>
        </div>
      </Card>

      {/* 3. 场景玩法 */}
      <Card
        tone="pink"
        title="直播场景与 1.1 视觉互动玩法"
        actions={<span className="scene-desc">{isLive ? "支持通话中热切换" : "选中即预设"}</span>}
      >
        <div className="scene-grid">
          {scenes
            .filter((p) => p.isLivePlay)
            .map((p) => (
              <button
                type="button"
                key={p.key}
                className={`scene-card ${activeSceneKey === p.key ? "active" : ""}`}
                onClick={() => applyScenePreset(p)}
              >
                <div className="scene-card-top">
                  <strong>{p.label}</strong>
                  <span className="scene-badge">{p.scenarioPreset}</span>
                </div>
                <span className="scene-desc">{p.scenarioDescription}</span>
              </button>
            ))}
        </div>
      </Card>

      {/* 4. 主播场控台 */}
      <Card
        tone="orange"
        title="主播场控台（1.1 主动播报 / 急停）"
        actions={
          <button
            type="button"
            className="mini-btn danger-outline"
            disabled={!isLive}
            onClick={handleCancelResponse}
            title="调用 MOSS-Live 1.1 response.cancel 立即中断当前播报"
          >
            立即停播
          </button>
        }
      >
        <div className="preset-row">
          {quickBroadcastPresets.map((q) => (
            <button
              type="button"
              key={q.label}
              className="chip"
              disabled={!isLive}
              onClick={() => handleHostBroadcast(q.mode, q.text, false)}
            >
              {q.label}
            </button>
          ))}
        </div>

        <Segmented<"speech" | "instructions">
          value={hostBroadcastMode}
          onChange={setHostBroadcastMode}
          options={[
            { value: "speech", label: "原样口播", title: "response.create speech" },
            { value: "instructions", label: "指令即兴", title: "response.create instructions" },
          ]}
        />

        <div className="row">
          <input
            type="text"
            value={hostBroadcastText}
            onChange={(e) => setHostBroadcastText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && isLive && hostBroadcastText.trim()) {
                handleHostBroadcast(hostBroadcastMode, hostBroadcastText, hostBroadcastInterrupt);
                setHostBroadcastText("");
              }
            }}
            placeholder={
              hostBroadcastMode === "speech"
                ? "输入要让数字人原样念出的口播词…"
                : "输入导演指令（如：预告下一个环节并感谢榜一大哥）…"
            }
          />
          <button
            type="button"
            className="mini-btn accent"
            disabled={!isLive || !hostBroadcastText.trim()}
            onClick={() => {
              handleHostBroadcast(hostBroadcastMode, hostBroadcastText, hostBroadcastInterrupt);
              setHostBroadcastText("");
            }}
          >
            播报
          </button>
        </div>

        <label className="pr-check">
          <input
            type="checkbox"
            checked={hostBroadcastInterrupt}
            onChange={(e) => setHostBroadcastInterrupt(e.target.checked)}
          />
          <span>立即打断当前说话（不勾选则自动排队最多 8 条）</span>
        </label>
      </Card>

      {/* 5. 弹幕池与外部桥接 */}
      <Card
        tone="emerald"
        title="直播弹幕池 & 外部桥接"
        actions={
          <div className="card-actions-row">
            <button
              type="button"
              className={`mini-btn ${autoReplyDanmaku ? "accent" : ""}`}
              onClick={handleToggleAutoDanmaku}
              title="开启后收到弹幕自动投喂 MOSS-Live 1.1 并口语回复"
            >
              {autoReplyDanmaku ? "自动接弹幕" : "手动点名"}
            </button>
            <button
              type="button"
              className={`mini-btn ${showStageDanmaku ? "accent" : ""}`}
              onClick={() => setShowStageDanmaku((v) => !v)}
              title="在左侧直播舞台叠加透明弹幕条（方便 OBS 推流）"
            >
              {showStageDanmaku ? "画面弹幕：开" : "画面弹幕：关"}
            </button>
          </div>
        }
      >
        <div className="danmaku-feed">
          {danmakuList.length === 0 && (
            <div className="chat-bubble sys">
              暂无弹幕：可用下方模拟器发测试弹幕，或用 cyber-xiaoya-danmaku 推送至 /api/danmaku
            </div>
          )}
          {danmakuList.slice(-18).map((dm) => (
            <div key={dm.id} className={`dm-row ${dm.danmakuType}`}>
              <div className="dm-meta">
                <span className={`dm-badge ${dm.danmakuType}`}>
                  {dm.danmakuType === "gift"
                    ? "礼物"
                    : dm.danmakuType === "enter"
                    ? "进场"
                    : dm.danmakuType === "superchat"
                    ? "SC"
                    : dm.source === "webhook"
                    ? "公屏"
                    : "弹幕"}
                </span>
                <span className="dm-user">{dm.user}</span>
                <span className="dm-status">
                  {dm.status === "dispatched" ? "已播" : dm.status === "queued" ? "排队" : "待点名"}
                </span>
              </div>
              <div className="dm-body">
                <span>
                  {dm.danmakuType === "gift" ? `送出 ${dm.count || 1} 个「${dm.gift || dm.content}」` : dm.content}
                </span>
                {dm.status === "received" && isLive && (
                  <button
                    type="button"
                    className="mini-btn accent"
                    onClick={() =>
                      handleSendDanmaku({
                        user: dm.user,
                        content: dm.content,
                        danmakuType: dm.danmakuType,
                        gift: dm.gift,
                        count: dm.count,
                        replyNow: true,
                      })
                    }
                  >
                    点名回复
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>

        <div className="preset-row">
          {sampleDanmaku.map((s) => (
            <button
              type="button"
              key={s.label}
              className="chip"
              onClick={() =>
                handleSendDanmaku({
                  user: s.user,
                  content: s.content,
                  danmakuType: s.danmakuType,
                  gift: s.gift,
                  count: s.count,
                })
              }
            >
              模拟：{s.label}
            </button>
          ))}
        </div>

        <div className="row">
          <input
            type="text"
            style={{ width: "92px", flex: "none" }}
            value={dmUserInput}
            onChange={(e) => setDmUserInput(e.target.value)}
            placeholder="观众昵称"
            aria-label="观众昵称"
          />
          <select
            style={{ width: "80px", flex: "none" }}
            value={dmTypeInput}
            onChange={(e) => setDmTypeInput(e.target.value as DanmakuType)}
            aria-label="弹幕类型"
          >
            <option value="chat">弹幕</option>
            <option value="gift">礼物</option>
            <option value="superchat">SC</option>
            <option value="enter">进场</option>
          </select>
          <input
            type="text"
            value={dmTextInput}
            onChange={(e) => setDmTextInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") handleSendDanmaku();
            }}
            placeholder="输入弹幕内容或礼物名…"
            aria-label="弹幕内容"
          />
          <button type="button" className="mini-btn accent" onClick={() => handleSendDanmaku()}>
            发送
          </button>
        </div>

        <label className="pr-check">
          <input type="checkbox" checked={dmInterrupt} onChange={(e) => setDmInterrupt(e.target.checked)} />
          <span>此条弹幕立即打断主播当前发言</span>
        </label>

        <div className="webhook-box">
          <div className="webhook-head">
            <span>外部弹幕推送接口（兼容 cyber-xiaoya-danmaku）</span>
            <button type="button" className="mini-btn" onClick={handleCopyWebhookCurl}>
              {copiedWebhook ? "已复制 curl" : "复制 curl"}
            </button>
          </div>
          <code>POST {liveWebhookUrl}</code>
        </div>
      </Card>
    </>
  );
}
