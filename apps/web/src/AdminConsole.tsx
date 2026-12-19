import { useEffect, useRef, useState } from "react";
import type {
  DanmakuEvent,
  LiveRoomStats,
  LocAvatarClientDiagnostics,
  LocAvatarSessionStatus,
  StageControlState,
  ViduActionQueueState,
  ViduSessionStatus,
} from "@momo/protocol";
import { apiFetch } from "./apiAuth";
import { Icon } from "./ui/Icon";
import { Button, Card, Checkbox, Field, Segmented, StatusPill } from "./ui/primitives";
import { buildStageUrl, openStagePopup } from "./lib/stageUrl";

interface LiveStatusSnapshot {
  liveSessionActive: boolean;
  liveModeActive: boolean;
  autoReplyDanmaku: boolean;
  idleChatterSec: number;
  webhookUrl: string;
  stats: LiveRoomStats;
  viduActions: ViduActionQueueState;
  recentDanmaku: DanmakuEvent[];
  brainBackend?: "moss" | "locavatar";
  backends?: { oneToOne: "moss" | "locavatar"; live: "moss" | "locavatar" };
  transport?: "ws" | "livekit";
  locAvatar?: LocAvatarSessionStatus;
  locAvatarLlmMode?: boolean;
  locAvatarClient?: LocAvatarClientDiagnostics | null;
}

const QUICK_ACTIONS = [
  "自然微笑看着镜头挥手打招呼",
  "对着镜头俏皮比心感谢大家",
  "轻轻点头认真倾听观众说话",
  "开心鼓掌欢迎新进直播间的朋友",
];

const QUICK_INSTRUCTS = [
  "热情欢迎刚进直播间的朋友，顺口引导大家点左上角关注，说话自然别像念广告",
  "聊一个轻松有趣的晚间话题，邀请公屏观众打字互动",
  "简短介绍一下你是基于开源项目 Momo 驱动的实时 AI 主播",
];

const QUICK_INSTRUCTS_LOCAVATAR = [
  "热情欢迎刚进直播间的朋友，顺口引导大家点左上角关注，说话自然别像念广告",
  "聊一个轻松有趣的晚间话题，邀请公屏观众打字互动，每人只回一两句",
  "简短介绍一下你是基于 LocAvatar 数字人内核与开源项目 Momo 驱动的 AI 主播",
];

function viduPhaseView(phase: ViduSessionStatus["phase"]): { text: string; tone: "live" | "warn" | "danger" | "neutral" | "muted" } {
  switch (phase) {
    case "creating":
    case "connecting":
      return { text: "启动中", tone: "warn" };
    case "live":
      return { text: "直播中", tone: "live" };
    case "stopping":
      return { text: "已结束", tone: "neutral" };
    case "unconfirmed":
      return { text: "停表待确认", tone: "warn" };
    case "error":
      return { text: "异常", tone: "danger" };
    default:
      return { text: "未开播", tone: "muted" };
  }
}

function summarize(text: string, max = 18): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function locAvatarPhaseText(phase?: LocAvatarSessionStatus["phase"]): string {
  switch (phase) {
    case "idle":
      return "未启动";
    case "connecting":
      return "连接中";
    case "ready":
      return "就绪";
    case "reconnecting":
      return "重连中";
    case "error":
      return "异常";
    default:
      return "—";
  }
}

function danmakuStatusText(status: DanmakuEvent["status"]): string {
  return status === "dispatched" ? "已下发" : status === "queued" ? "排队中" : "已接收";
}

export default function AdminConsole() {
  const [live, setLive] = useState<LiveStatusSnapshot | null>(null);
  const [viduStatus, setViduStatus] = useState<ViduSessionStatus>({ phase: "idle" });
  const [stageCtrl, setStageCtrl] = useState<StageControlState>({
    fit: "9x16",
    showAiLabel: true,
    showHud: false,
    commandSeq: 0,
  });
  const [speechText, setSpeechText] = useState("");
  const [instructText, setInstructText] = useState("");
  const [interruptSpeak, setInterruptSpeak] = useState(false);
  const [customAction, setCustomAction] = useState("");
  const [dmUser, setDmUser] = useState("榜一大哥");
  const [dmText, setDmText] = useState("");
  const [toast, setToast] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [ctrlBusy, setCtrlBusy] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [dmBusy, setDmBusy] = useState(false);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const liveBackend = live?.brainBackend ?? live?.backends?.live ?? "moss";
  const isLocAvatarLive = liveBackend === "locavatar";
  const quickInstructs = isLocAvatarLive ? QUICK_INSTRUCTS_LOCAVATAR : QUICK_INSTRUCTS;
  const viduPhase = viduPhaseView(viduStatus.phase);

  const showToast = (ok: boolean, text: string) => {
    setToast({ ok, text });
    if (toastTimerRef.current !== null && typeof clearTimeout === "function") {
      clearTimeout(toastTimerRef.current);
    }
    if (typeof setTimeout === "function") {
      toastTimerRef.current = setTimeout(() => {
        setToast(null);
        toastTimerRef.current = null;
      }, 3000);
    }
  };

  const refreshAll = async () => {
    try {
      const [liveRes, stageRes] = await Promise.all([
        apiFetch("/api/live/status").then((r) => r.json()),
        apiFetch("/api/stage/state").then((r) => r.json()),
      ]);
      if (liveRes?.ok) setLive(liveRes);
      if (stageRes?.ok) {
        if (stageRes.stageControl) setStageCtrl(stageRes.stageControl);
        if (stageRes.viduStatus) setViduStatus(stageRes.viduStatus);
      }
    } catch {
      // keep previous snapshot on transient poll failure
    }
  };

  useEffect(() => {
    void refreshAll();
    const timer = window.setInterval(() => {
      // Pause polling while the tab is hidden to avoid background request churn.
      if (typeof document !== "undefined" && document.hidden) return;
      void refreshAll();
    }, 1500);
    const onVisible = () => {
      if (!document.hidden) void refreshAll();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      if (toastTimerRef.current !== null && typeof clearTimeout === "function") {
        clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const postStageControl = async (patch: Record<string, unknown>, label: string) => {
    setCtrlBusy(true);
    try {
      const res = await apiFetch("/api/stage/control", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      const data = await res.json();
      if (data?.ok) {
        if (data.stageControl) setStageCtrl(data.stageControl);
        showToast(true, label);
        void refreshAll();
      } else {
        showToast(false, data?.error || "控制失败");
      }
    } catch (err) {
      showToast(false, String(err));
    } finally {
      setCtrlBusy(false);
    }
  };

  const handleSpeak = async (mode: "speak" | "instruct") => {
    const text = (mode === "speak" ? speechText : instructText).trim();
    if (!text) return;
    setBusy(true);
    try {
      const url = mode === "speak" ? "/api/live/speak" : "/api/live/instruct";
      const body = mode === "speak" ? { speech: text, interrupt: interruptSpeak } : { instructions: text, interrupt: interruptSpeak };
      const res = await apiFetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (data?.ok) {
        showToast(true, mode === "speak" ? "已发送指定口播（主播即将原话念出）" : "已下发导演指令（主播即将自由发挥）");
        if (mode === "speak") setSpeechText("");
        else setInstructText("");
      } else {
        showToast(false, data?.error || "发送失败：请先在开播窗口开启直播或纯语音彩排");
      }
    } catch (err) {
      showToast(false, String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleAction = async (text: string) => {
    const clean = text.trim();
    if (!clean) return;
    setActionBusy(true);
    try {
      const res = await apiFetch("/api/vidu/action", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: clean, priority: "high" }),
      });
      const data = await res.json();
      if (data?.ok) {
        showToast(true, `已触发主播动作：${clean}`);
        setCustomAction("");
      } else {
        showToast(false, data?.error || "当前未开启微度视频直播，无法触发肢体动作");
      }
    } catch (err) {
      showToast(false, String(err));
    } finally {
      setActionBusy(false);
    }
  };

  const handleSendDanmaku = async (danmakuType: "chat" | "gift" | "superchat") => {
    const content = dmText.trim() || (danmakuType === "gift" ? "浪漫比心" : "");
    if (!content) return;
    setDmBusy(true);
    try {
      const res = await apiFetch("/api/danmaku", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          user: dmUser.trim() || "导播测试",
          content,
          danmakuType,
          gift: danmakuType === "gift" ? content : undefined,
          count: danmakuType === "gift" ? 3 : undefined,
          source: "admin",
          interrupt: danmakuType === "superchat",
        }),
      });
      const data = await res.json();
      if (data?.ok) {
        showToast(
          true,
          `已推送${danmakuType === "gift" ? "礼物" : danmakuType === "superchat" ? "醒目留言" : "弹幕"}到主播队列`
        );
        setDmText("");
        void refreshAll();
      } else {
        showToast(false, data?.error || "发送失败");
      }
    } catch (err) {
      showToast(false, String(err));
    } finally {
      setDmBusy(false);
    }
  };

  const handleOpenStagePopup = () => {
    const url = buildStageUrl({
      fit: stageCtrl.fit,
      aiLabel: stageCtrl.showAiLabel,
      hud: stageCtrl.showHud,
      audioSink: "BlackHole",
      autostart: true,
    });
    const win = openStagePopup(url, "MomoStage9x16");
    if (!win) showToast(false, "弹窗被浏览器拦截：请允许本站弹出窗口后重试");
  };

  const handleCopyDycastWs = async () => {
    const ws = "ws://127.0.0.1:8787/ws/dycast";
    await navigator.clipboard?.writeText(ws).catch(() => {});
    showToast(true, `已复制 dycast 直连地址：${ws}`);
  };

  return (
    <div className="admin-page">
      <div className="admin-shell">
        <header className="admin-header">
          <div>
            <div className="admin-title-row">
              <h1 className="admin-title">Momo 导播台</h1>
              <StatusPill tone={live?.liveSessionActive ? "live" : "muted"}>
                {live?.liveSessionActive ? "在播" : "未开播"}
              </StatusPill>
              <StatusPill tone="neutral" title={`直播后端：${isLocAvatarLive ? "LocAvatar" : "MOSS-Live 1.1"}`}>
                后端 {isLocAvatarLive ? "LocAvatar" : "MOSS-Live"}
              </StatusPill>
              <StatusPill tone={viduPhase.tone} title={`微度会话阶段：${viduStatus.phase}`}>
                微度：{viduPhase.text}
              </StatusPill>
            </div>
            <p className="admin-sub">
              独立后台操控正在播出的 <code>/stage</code> 纯净画面：不断流、不碰直播伴侣捕获窗口，随时发口播、切比例、控动作、看真实弹幕。
            </p>
          </div>
          <div className="admin-actions">
            <Button variant="primary" size="sm" icon="external" onClick={handleOpenStagePopup}>
              弹出 9:16 纯净播控窗
            </Button>
            <Button size="sm" icon="sliders" onClick={() => window.open("/", "_blank")}>
              打开完整工作台
            </Button>
            <Button size="sm" icon="copy" onClick={() => void handleCopyDycastWs()}>
              复制 dycast 地址
            </Button>
          </div>
        </header>

        {toast && (
          <div className={`admin-toast ${toast.ok ? "ok" : "err"}`} role="status">
            <Icon name={toast.ok ? "check" : "warning"} size={14} />
            <span>{toast.text}</span>
          </div>
        )}

        <div className="admin-grid">
          {/* 后台让主播说话 */}
          <Card
            tone="cyan"
            title="后台让主播说话"
            actions={
              <Checkbox checked={interruptSpeak} onChange={setInterruptSpeak}>
                立即打断并插播
              </Checkbox>
            }
          >
            <Field label="指定台词原话朗读" hint="POST /api/live/speak">
              <textarea
                rows={2}
                value={speechText}
                onChange={(e) => setSpeechText(e.target.value)}
                placeholder="例如：欢迎刚进来的朋友！点点左上角关注，公屏想聊什么都可以打出来～"
              />
              <div className="admin-inline-row admin-field-actions">
                <Button variant="primary" size="sm" icon="play" loading={busy} disabled={!speechText.trim()} onClick={() => void handleSpeak("speak")}>
                  立刻原话念出
                </Button>
              </div>
            </Field>

            <Field
              label={`导演指令自由发挥${isLocAvatarLive ? " · LocAvatar LLM 口播合成" : ""}`}
              hint={
                isLocAvatarLive
                  ? "POST /api/live/instruct · LocAvatar 下导演指令不会原样朗读：开启直播 LLM 时由网关合成 1–2 句口播，否则返回 501。"
                  : "POST /api/live/instruct"
              }
            >
              <textarea
                rows={2}
                value={instructText}
                onChange={(e) => setInstructText(e.target.value)}
                placeholder="例如：用温柔撒娇的语气感谢榜一大哥，顺便问问大家晚上吃的什么"
              />
              <div className="admin-inline-row admin-field-actions">
                <Button variant="primary" size="sm" icon="play" loading={busy} disabled={!instructText.trim()} onClick={() => void handleSpeak("instruct")}>
                  下发导演指令
                </Button>
              </div>
            </Field>

            <div className="admin-section-label">快捷话术（点击填入上方指令框）</div>
            <div className="admin-quick-list">
              {quickInstructs.map((q, idx) => (
                <button
                  key={q}
                  type="button"
                  className="admin-quick-btn"
                  title={q}
                  disabled={busy}
                  onClick={() => setInstructText(q)}
                >
                  {idx + 1}. {summarize(q, 20)}
                </button>
              ))}
            </div>
          </Card>

          {/* 远程控制纯净输出画面 */}
          <Card tone="violet" title="远程控制纯净输出画面">
            <Field label="画面填充比例（适配直播伴侣窗口 / 浏览器 / 桌面采集）">
              <Segmented<"9x16" | "fill">
                value={stageCtrl.fit === "fill" ? "fill" : "9x16"}
                onChange={(next) =>
                  void postStageControl(
                    { fit: next },
                    next === "fill" ? "已切为铺满整个窗口（无黑边）" : "已切为标准 9:16 竖屏"
                  )
                }
                options={[
                  { value: "9x16", label: "9:16 竖屏" },
                  { value: "fill", label: "铺满窗口" },
                ]}
              />
            </Field>

            <div className="admin-section-label">画面与弹幕开关</div>
            <div className="admin-check-stack">
              <Checkbox
                checked={stageCtrl.showAiLabel}
                disabled={ctrlBusy}
                onChange={(next) => void postStageControl({ showAiLabel: next }, next ? "已开启 AI 合规角标" : "已关闭 AI 合规角标")}
              >
                显示左上角「AI 合成内容 · 虚拟数字人直播」合规角标
              </Checkbox>
              <Checkbox
                checked={stageCtrl.showHud}
                disabled={ctrlBusy}
                onChange={(next) => void postStageControl({ showHud: next }, next ? "已开启舞台演示 HUD" : "已关闭舞台演示 HUD")}
              >
                叠加模拟弹幕 / 进房 HUD（推真实抖音建议关闭防重影）
              </Checkbox>
              <Checkbox
                checked={Boolean(live?.autoReplyDanmaku)}
                disabled={ctrlBusy}
                onChange={(next) =>
                  void postStageControl(
                    { autoReplyDanmaku: next },
                    next ? "已开启自动回复弹幕" : "已暂停自动回复弹幕"
                  )
                }
              >
                自动回复公屏弹幕与礼物（关闭后仅记录不自动发言）
              </Checkbox>
            </div>

            <Field label="冷场自动暖场间隔（防抖音判无人挂机）">
              <div className="card-actions-row">
                {[0, 15, 25, 45].map((sec) => (
                  <Button
                    key={sec}
                    size="sm"
                    variant={live?.idleChatterSec === sec ? "primary" : "secondary"}
                    disabled={ctrlBusy}
                    onClick={() =>
                      void postStageControl(
                        { idleChatterSec: sec },
                        sec === 0 ? "已关闭冷场暖场" : `冷场暖场已设为 ${sec} 秒`
                      )
                    }
                  >
                    {sec === 0 ? "关闭" : `${sec}s`}
                  </Button>
                ))}
              </div>
            </Field>

            <div className="card-actions-row admin-divider">
              <Button
                size="sm"
                icon="broadcast"
                disabled={ctrlBusy}
                onClick={() => void postStageControl({ presenting: true }, "已远程将主页面切入纯净输出")}
              >
                远程切纯净输出
              </Button>
              <Button
                size="sm"
                icon="settings"
                disabled={ctrlBusy}
                onClick={() => void postStageControl({ presenting: false }, "已远程切回完整控制台")}
              >
                远程返回控制台
              </Button>
              <Button
                size="sm"
                icon="refresh"
                disabled={ctrlBusy}
                onClick={() => void postStageControl({ command: "resubscribe" }, "已触发远程重拉微度视频流")}
              >
                远程重拉画面
              </Button>
              <Button
                size="sm"
                variant="danger"
                icon="stop"
                disabled={ctrlBusy}
                onClick={() => void postStageControl({ command: "hangup" }, "已下发远程下播指令")}
              >
                远程安全下播
              </Button>
            </div>
          </Card>

          {/* 动作触发 & 实时弹幕监控 */}
          <Card tone="orange" title={isLocAvatarLive ? "实时弹幕监控（LocAvatar 动作由 LLM 口播代替）" : "动作触发 & 实时弹幕监控"}>
            {!isLocAvatarLive && (
              <>
                <div className="card-actions-row admin-row-gap">
                  {QUICK_ACTIONS.map((act) => (
                    <Button
                      key={act}
                      size="sm"
                      title={act}
                      loading={actionBusy}
                      onClick={() => void handleAction(act)}
                    >
                      {act.slice(0, 6)}
                    </Button>
                  ))}
                </div>
                <div className="admin-inline-row">
                  <input
                    type="text"
                    value={customAction}
                    onChange={(e) => setCustomAction(e.target.value)}
                    placeholder="自定义微度肢体动作…"
                    aria-label="自定义微度肢体动作"
                  />
                  <Button
                    variant="primary"
                    size="sm"
                    loading={actionBusy}
                    disabled={!customAction.trim()}
                    onClick={() => void handleAction(customAction)}
                  >
                    触发动作
                  </Button>
                </div>
              </>
            )}

            <Field label="手动插播弹幕 / 礼物（验证队列与主播回复）">
              <div className="admin-inline-row">
                <input
                  type="text"
                  className="admin-input-narrow"
                  value={dmUser}
                  onChange={(e) => setDmUser(e.target.value)}
                  placeholder="昵称"
                  aria-label="观众昵称"
                />
                <input
                  type="text"
                  value={dmText}
                  onChange={(e) => setDmText(e.target.value)}
                  placeholder="输入弹幕或礼物名…"
                  aria-label="弹幕或礼物内容"
                />
              </div>
              <div className="card-actions-row">
                <Button size="sm" loading={dmBusy} disabled={!dmText.trim()} onClick={() => void handleSendDanmaku("chat")}>
                  发弹幕
                </Button>
                <Button size="sm" loading={dmBusy} onClick={() => void handleSendDanmaku("gift")}>
                  刷礼物 ×3
                </Button>
                <Button variant="primary" size="sm" loading={dmBusy} disabled={!dmText.trim()} onClick={() => void handleSendDanmaku("superchat")}>
                  醒目留言（优先插队）
                </Button>
              </div>
            </Field>

            <div className="admin-section-label">
              实时收到弹幕：{live?.stats?.totalDanmaku ?? 0} 条 · 礼物：{live?.stats?.totalGiftCount ?? 0} 个 · 待回复队列：
              {live?.stats?.pendingQueue ?? 0}
            </div>
            <div className="admin-danmaku-list">
              {(live?.recentDanmaku || [])
                .slice(-15)
                .reverse()
                .map((dm) => (
                  <div key={dm.id} className={`admin-danmaku-item ${dm.danmakuType === "gift" ? "gift" : ""}`}>
                    <span className="dm-user">
                      [{dm.source}] {dm.user}：
                    </span>
                    <span>
                      {dm.danmakuType === "gift" ? `送出 ${dm.gift || dm.content} ×${dm.count || 1}` : dm.content}
                    </span>
                    <span className="dm-meta">({danmakuStatusText(dm.status)})</span>
                  </div>
                ))}
              {(!live?.recentDanmaku || live.recentDanmaku.length === 0) && (
                <div className="admin-empty">
                  暂无弹幕；将 dycast 转发填为 ws://127.0.0.1:8787/ws/dycast 即可在此实时看到所有观众回复。
                </div>
              )}
            </div>
          </Card>

          {/* LocAvatar 状态与客户端诊断 */}
          <Card tone="amber" title="LocAvatar 状态与客户端诊断">
            {!isLocAvatarLive && (
              <div className="admin-empty admin-row-gap">
                当前直播后端为 MOSS-Live；要启用 LocAvatar 直播需设置 BRAIN_BACKEND_LIVE=locavatar。
              </div>
            )}
            <div className="admin-metric-grid">
              <div>
                阶段：<strong title={live?.locAvatar?.phase}>{locAvatarPhaseText(live?.locAvatar?.phase)}</strong>
              </div>
              <div>已连接：{live?.locAvatar?.connected ? "是" : "否"}</div>
              <div>订阅者：{live?.locAvatar?.subscribers ?? 0}</div>
              <div>队列深度：{live?.locAvatar?.queueDepth ?? "—"}</div>
              <div>Epoch：{live?.locAvatar?.epoch ?? "—"}</div>
              <div>重连次数：{live?.locAvatar?.reconnects ?? 0}</div>
              <div>
                RTMP：{live?.locAvatar?.rtmpActive ? "推流中" : "未推流"}（丢 {live?.locAvatar?.rtmpDropped ?? 0} · 重启{" "}
                {live?.locAvatar?.rtmpRestarts ?? 0}）
              </div>
              <div>Say 丢弃：{live?.locAvatar?.sayDropped ?? 0}</div>
              <div>
                会话时长：
                {live?.locAvatar?.sessionDurationMs !== undefined
                  ? `${(live.locAvatar.sessionDurationMs / 60000).toFixed(1)} 分钟`
                  : "—"}
              </div>
              {live?.locAvatar?.sessionCostCnyTotal !== undefined && live.locAvatar.sessionCostCnyTotal > 0 && (
                <div>
                  估算成本：¥{live.locAvatar.sessionCostCnyTotal.toFixed(2)}
                  {live.locAvatar.sessionCostCny !== undefined
                    ? `（当前会话 ¥${live.locAvatar.sessionCostCny.toFixed(2)}）`
                    : ""}
                </div>
              )}
              {live?.locAvatar?.gpuMemoryUsedMb !== undefined && (
                <div>
                  显存：{live.locAvatar.gpuMemoryUsedMb}
                  {live.locAvatar.gpuMemoryTotalMb ? ` / ${live.locAvatar.gpuMemoryTotalMb}` : ""} MB
                </div>
              )}
              {live?.locAvatar?.gpuFps !== undefined && <div>GPU FPS：{live.locAvatar.gpuFps.toFixed(1)}</div>}
              <div>传输：{live?.transport ?? "—"}</div>
              <div>弹幕 LLM：{live?.locAvatarLlmMode ? "开启" : "关闭 / 未配置"}</div>
            </div>

            <div className="admin-section-label">客户端播放器（每 5 秒上报）</div>
            {live?.locAvatarClient ? (
              <div className="admin-metric-grid">
                <div>传输：{live.locAvatarClient.transport}</div>
                <div>延迟：{live.locAvatarClient.latencySec.toFixed(2)}s</div>
                <div>缓冲：{live.locAvatarClient.bufferedSec.toFixed(2)}s</div>
                <div>队列：{live.locAvatarClient.queueDepth}</div>
                <div>
                  追加 / 丢弃：{live.locAvatarClient.appendedChunks} / {live.locAvatarClient.droppedChunks}
                </div>
                <div>
                  Seek / 重置：{live.locAvatarClient.seekCount} / {live.locAvatarClient.resetCount}
                </div>
                <div>自动播放被拦：{live.locAvatarClient.autoplayBlocked ? "是" : "否"}</div>
                {live.locAvatarClient.lastLivekitError && (
                  <div className="admin-metric-err">LiveKit 错误：{live.locAvatarClient.lastLivekitError}</div>
                )}
              </div>
            ) : (
              <div className="admin-empty">暂无客户端上报（开播窗口连接 LocAvatar 后每 5 秒上报）。</div>
            )}
            <div className="admin-footnote">
              LiveKit 切换由开播窗口 /stage 收到 livekit.token 后自动双栈完成；本后台可观察切换结果与失败原因。
            </div>
          </Card>
        </div>
      </div>
    </div>
  );
}
