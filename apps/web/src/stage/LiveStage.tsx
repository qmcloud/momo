import type { CSSProperties } from "react";
import type { DanmakuEvent, ViduActionQueueItem } from "@momo/protocol";
import { Icon } from "../ui/Icon";

export interface LiveFloatingHeart {
  id: string;
  emoji: string;
  offsetX: number;
  driftX: number;
}

export interface StageGiftToast {
  id: string;
  user: string;
  kind: "gift" | "superchat";
  text: string;
  count?: number;
}

export interface StageEnterRibbon {
  id: string;
  user: string;
  level: number;
}

export interface LiveStageProps {
  personaName: string;
  anchorAvatarUrl: string;
  liveLikeCount: number;
  liveFollowed: boolean;
  onToggleFollow: () => void;
  liveViewerCount: number;
  activeAction: ViduActionQueueItem | null;
  isViduLive: boolean;
  floatingHearts: LiveFloatingHeart[];
  liveStageInput: string;
  onLiveStageInputChange: (value: string) => void;
  onStageSendDanmaku: () => void;
  isLive: boolean;
  micMuted: boolean;
  onToggleMic: () => void;
  onNeedLiveHint: () => void;
  vuLevel: (level: number) => string;
  onQuickGift: () => void;
  onQuickLike: () => void;
  formatLikes: (n: number) => string;
}

export function LiveStage({
  personaName,
  anchorAvatarUrl,
  liveLikeCount,
  liveFollowed,
  onToggleFollow,
  liveViewerCount,
  activeAction,
  isViduLive,
  floatingHearts,
  liveStageInput,
  onLiveStageInputChange,
  onStageSendDanmaku,
  isLive,
  micMuted,
  onToggleMic,
  onNeedLiveHint,
  vuLevel,
  onQuickGift,
  onQuickLike,
  formatLikes,
}: LiveStageProps) {
  return (
    <>
      {/* Top-Left Douyin Anchor Capsule */}
      <div className="douyin-top-bar">
        <div className="douyin-anchor-pill">
          <img src={anchorAvatarUrl} alt={personaName} className="douyin-anchor-avatar" />
          <div className="douyin-anchor-info">
            <strong>{personaName} · 直播间</strong>
            <span>
              <Icon name="heart" size={11} /> {formatLikes(liveLikeCount)} 本场点赞
            </span>
          </div>
          <button
            type="button"
            className={`douyin-follow-btn ${liveFollowed ? "followed" : ""}`}
            onClick={onToggleFollow}
          >
            {liveFollowed ? "已关注" : "+ 关注"}
          </button>
        </div>

        {/* Top-Right Online Viewers ONLY (zero LIVE badge clutter!) */}
        <div className="douyin-top-right">
          <div className="douyin-viewers-pill" title="实时在线观众（演示数据）">
            <span className="viewer-dots">
              <i style={{ background: "#f472b6" }} />
              <i style={{ background: "#60a5fa" }} />
              <i style={{ background: "#fbbf24" }} />
            </span>
            <span>{liveViewerCount.toLocaleString()}</span>
          </div>
        </div>
      </div>

      {/* Tiny voice-triggered gesture indicator ONLY while an action runs (never covers host!) */}
      {activeAction && isViduLive && (
        <div className="douyin-sub-badges">
          <span className="stage-action-toast">
            <Icon name="play" size={11} /> {activeAction.source === "voice" ? "语音动作" : "动作"}：
            {activeAction.text.slice(0, 10)}
          </span>
        </div>
      )}

      {/* Floating Hearts Fountain (right edge) */}
      <div className="floating-hearts-layer" aria-hidden="true">
        {floatingHearts.map((h) => (
          <span
            key={h.id}
            className="floating-heart"
            style={
              {
                right: `${18 + h.offsetX}px`,
                "--drift-x": `${h.driftX}px`,
              } as CSSProperties
            }
          >
            {h.emoji}
          </span>
        ))}
      </div>

      {/* Douyin On-Stage Bottom Interactive Bar (直接打弹幕 + 连麦内置声波 + 送礼 + 点赞) */}
      <div className="douyin-bottom-bar">
        <div className="douyin-input-wrap">
          <input
            type="text"
            value={liveStageInput}
            onChange={(e) => onLiveStageInputChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") onStageSendDanmaku();
            }}
            placeholder="说点什么…"
            aria-label="模拟发送弹幕"
          />
          {liveStageInput.trim() && (
            <button type="button" className="douyin-send-mini" onClick={onStageSendDanmaku}>
              发送
            </button>
          )}
        </div>
        <button
          type="button"
          className={`douyin-action-pill ${isLive && !micMuted ? "cohost-active" : ""}`}
          onClick={() => {
            if (isLive) {
              onToggleMic();
            } else {
              onNeedLiveHint();
            }
          }}
          title={
            isLive
              ? micMuted
                ? "点击开启连麦麦克风"
                : "连麦中，直接说「微笑/点头/挥手/比心」可控动作"
              : "开播后可一键连麦语音对话"
          }
        >
          <Icon name={isLive && !micMuted ? "mic" : "micOff"} size={13} />
          {isLive ? (micMuted ? "开连麦" : "连麦") : "连麦"}
          {isLive && !micMuted && (
            <span className="vu-bars" style={{ marginLeft: "4px" }}>
              <span style={{ height: vuLevel(0.6) }} />
              <span style={{ height: vuLevel(1.0) }} />
            </span>
          )}
        </button>
        <button
          type="button"
          className="douyin-icon-btn gift"
          onClick={onQuickGift}
          title="刷 3 个浪漫比心礼物"
          aria-label="模拟送礼"
        >
          <Icon name="gift" size={16} />
        </button>
        <button
          type="button"
          className="douyin-icon-btn like"
          onClick={onQuickLike}
          title="给主播点赞飘心"
          aria-label="模拟点赞"
        >
          <Icon name="heart" size={16} />
        </button>
      </div>
    </>
  );
}

export interface StageFeedProps {
  show: boolean;
  stageGiftToast: StageGiftToast | null;
  stageEnterRibbon: StageEnterRibbon | null;
  danmakuList: DanmakuEvent[];
}

export function StageFeed({ show, stageGiftToast, stageEnterRibbon, danmakuList }: StageFeedProps) {
  if (!show || (!stageGiftToast && !stageEnterRibbon && danmakuList.length === 0)) return null;
  const giftCount = stageGiftToast ? stageGiftToast.count || 1 : 1;
  return (
    <div className="douyin-feed-column">
      {stageGiftToast && (
        <div key={stageGiftToast.id} className={`stage-gift-toast ${stageGiftToast.kind}`}>
          <span className="gift-toast-icon">
            {stageGiftToast.kind === "gift" ? <Icon name="gift" size={14} /> : <Icon name="heart" size={14} />}
          </span>
          <div className="gift-toast-body">
            <strong>{stageGiftToast.user}</strong>
            <span>
              {stageGiftToast.kind === "gift"
                ? `送出 ${stageGiftToast.text} ×${giftCount}`
                : stageGiftToast.text}
            </span>
          </div>
        </div>
      )}
      {stageEnterRibbon && (
        <div key={stageEnterRibbon.id} className="douyin-enter-ribbon">
          <span className="douyin-lv">Lv.{stageEnterRibbon.level}</span>
          <strong>{stageEnterRibbon.user}</strong>
          <span>来了</span>
        </div>
      )}
      {danmakuList.slice(-3).map((dm) => (
        <div key={dm.id} className={`stage-dm-item ${dm.danmakuType}`}>
          <span className={`stage-dm-lv ${dm.danmakuType}`}>
            {dm.danmakuType === "gift"
              ? "礼"
              : dm.danmakuType === "superchat"
              ? "SC"
              : dm.danmakuType === "enter"
              ? "进"
              : "Lv12"}
          </span>
          <span className="stage-dm-user">{dm.user}</span>
          <span className="stage-dm-text">
            {dm.danmakuType === "gift" ? `送出 ${dm.count || 1}×${dm.gift || dm.content}` : dm.content}
          </span>
        </div>
      ))}
    </div>
  );
}
