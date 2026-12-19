import type { DanmakuEvent, DanmakuType } from "@momo/protocol";

// Live-streaming danmaku pure helpers: normalization, priority scheduling, gift combo
// coalescing, speech templates and the bounded pending batch queue (moved out of server.ts).

export const PENDING_DANMAKU_LIMIT = 16;
export const DANMAKU_BATCH_SIZE = 4;

export const IDLE_WARMUP_DIRECTIVES = [
  "直播间暂时有点安静，请像真人主播一样自然和镜头里的观众聊一句近况，顺便引导大家在弹幕里发个「挥手」或提个问题，1到2句轻松亲切。",
  "直播间刚好有小段空白，请热情自然地招呼新刷进来的朋友点点关注，聊聊今天直播间的互动玩法（打弹幕、送礼物比心），1到2句口语化表达。",
  "请轻松自然地暖一下场，问问大家现在在做什么，顺便预告接下来可以试试让你比心、点赞或实时答疑，1到2句活泼自然。",
];

export const LOCAVATAR_IDLE_LINES = [
  "直播间有点安静，大家点点关注，想听我说什么可以在弹幕里打个招呼。",
  "刚进来的朋友欢迎点点关注，今天想聊什么，弹幕告诉我吧。",
  "大家现在都在做什么呢？在弹幕里陪我聊聊天吧。",
];

export interface NormalizedDanmakuItem {
  skip?: boolean;
  user: string;
  content: string;
  danmakuType: DanmakuType;
  gift?: string;
  count?: number;
  source: string;
  interrupt: boolean;
  autoReply?: boolean;
}

/**
 * Builds the external-danmaku normalizer (dycast / DouyinLiveWebFetcher / webhook payloads).
 * Keeps the per-normalizer like-flood throttle state local so it can be unit tested.
 */
export function createDanmakuNormalizer(
  now: () => number = () => Date.now()
): (raw: Record<string, any>) => NormalizedDanmakuItem {
  let lastDouyinLikeReplyTs = 0;
  return (raw: Record<string, any>): NormalizedDanmakuItem => {
    // Unwrap nested `data` object used by popular Douyin WS tools like dycast / DouyinLiveWebFetcher
    const src: Record<string, any> =
      raw.data && typeof raw.data === "object" && !Array.isArray(raw.data)
        ? { ...raw, ...raw.data }
        : raw;

    const userObj = typeof src.user === "object" && src.user !== null ? src.user : null;
    const user = String(
      userObj?.nickname ||
        userObj?.name ||
        src.nickname ||
        src.username ||
        src.sender ||
        (typeof src.user === "string" ? src.user : "") ||
        "直播间观众"
    );

    const methodOrType = String(
      raw.method || raw.event || src.danmakuType || raw.type || src.type || ""
    ).toLowerCase();

    // Skip dycast room-info handshake objects and non-chat room stats/rank/control events
    if (
      (!methodOrType && !src.content && !src.text && !src.message && !src.gift && !src.giftName) ||
      methodOrType.includes("roomuserseq") ||
      methodOrType.includes("roomstats") ||
      methodOrType.includes("roomrank") ||
      methodOrType.includes("roomdatasync") ||
      methodOrType.includes("controlmessage") ||
      methodOrType.includes("fansclub")
    ) {
      return {
        skip: true,
        user,
        content: "",
        danmakuType: "chat",
        source: String(src.source || "dycast"),
        interrupt: false,
      };
    }

    let danmakuType: DanmakuType = "chat";
    if (methodOrType.includes("superchat") || methodOrType === "sc") {
      danmakuType = "superchat";
    } else if (methodOrType.includes("gift")) {
      danmakuType = "gift";
    } else if (methodOrType.includes("member") || methodOrType.includes("enter") || methodOrType.includes("join")) {
      danmakuType = "enter";
    } else if (methodOrType.includes("social")) {
      return {
        user,
        content: String(src.content || "刚刚关注了主播"),
        danmakuType: "chat",
        source: String(src.source || "dycast"),
        interrupt: false,
        autoReply: typeof src.autoReply === "boolean" ? src.autoReply : undefined,
      };
    } else if (methodOrType.includes("like") || methodOrType.includes("digg")) {
      // Gently throttle Douyin like floods (at most 1 thank-you every 15s) unless forced
      const timestamp = now();
      if (!src.force && timestamp - lastDouyinLikeReplyTs < 15_000) {
        return {
          skip: true,
          user,
          content: "",
          danmakuType: "chat",
          source: String(src.source || "douyin"),
          interrupt: false,
        };
      }
      lastDouyinLikeReplyTs = timestamp;
      const likeCount = Number(src.count || src.likeCount || src.total || 1);
      return {
        user,
        content: `给主播狂点了 ${Math.max(1, Math.round(likeCount))} 个赞`,
        danmakuType: "chat",
        source: String(src.source || "douyin"),
        interrupt: false,
        autoReply: typeof src.autoReply === "boolean" ? src.autoReply : undefined,
      };
    }

    const giftObj = typeof src.gift === "object" && src.gift !== null ? src.gift : null;
    const giftRaw = src.giftName || src.gift_name || giftObj?.name || (typeof src.gift === "string" ? src.gift : "");
    const gift = giftRaw ? String(giftRaw) : undefined;
    const countNum = Number(
      src.count ?? giftObj?.count ?? src.giftCount ?? src.gift_count ?? src.repeat_count ?? src.combo_count
    );
    const count = Number.isFinite(countNum) && countNum > 0 ? Math.round(countNum) : undefined;
    const content = String(
      src.content || src.text || src.message || (danmakuType === "gift" ? gift || "送出礼物" : "")
    );

    return {
      user,
      content,
      danmakuType,
      gift,
      count,
      source: String(src.source || (raw.method || raw.data ? "douyin" : "webhook")),
      interrupt: Boolean(src.interrupt),
      autoReply: typeof src.autoReply === "boolean" ? src.autoReply : undefined,
    };
  };
}

export function danmakuPriorityRank(item: DanmakuEvent): number {
  if (item.interrupt) return 4;
  if (item.danmakuType === "superchat") return 3;
  if (item.danmakuType === "gift") return 2;
  if (item.danmakuType === "chat") return 1;
  return 0; // enter
}

/** Priority order: interrupt > superchat > gift > chat > enter (oldest first within same tier). */
export function sortDanmakuByPriority(items: DanmakuEvent[]): DanmakuEvent[] {
  return items.sort((a, b) => {
    const diff = danmakuPriorityRank(b) - danmakuPriorityRank(a);
    return diff !== 0 ? diff : a.ts - b.ts;
  });
}

export function formatDanmakuLine(item: DanmakuEvent): string {
  if (item.danmakuType === "gift") {
    const giftName = item.gift || item.content || "小礼物";
    const cnt = item.count && item.count > 1 ? `${item.count} 个` : "1 个";
    return `[直播间礼物] 观众「${item.user}」送出了 ${cnt}「${giftName}」`;
  }
  if (item.danmakuType === "enter") {
    return `[直播间进场] 观众「${item.user}」刚刚进入了直播间`;
  }
  if (item.danmakuType === "superchat") {
    return `[直播间醒目留言] 观众「${item.user}」说：${item.content}`;
  }
  return `[直播间弹幕] 观众「${item.user}」说：${item.content}`;
}

export function formatDanmakuSpeech(item: DanmakuEvent): string {
  if (item.danmakuType === "gift") {
    const giftName = item.gift || item.content || "小礼物";
    const cnt = item.count && item.count > 1 ? `${item.count} 个` : "";
    return `谢谢${item.user}送出的${cnt}${giftName}`;
  }
  if (item.danmakuType === "enter") {
    return `${item.user}欢迎来到直播间`;
  }
  if (item.danmakuType === "superchat") {
    return `感谢${item.user}的醒目留言：${item.content}`;
  }
  return `回复${item.user}：${item.content}`;
}

/** Director instruction for a danmaku batch (used for MOSS createResponse & LocAvatar LLM compose). */
export function pickDanmakuDirective(batch: DanmakuEvent[]): string {
  const hasGift = batch.some((b) => b.danmakuType === "gift");
  const hasSuperchat = batch.some((b) => b.danmakuType === "superchat");
  if (hasGift) {
    return "请立刻热情真诚地感谢刚才送礼物的直播间观众（可提到礼物名和连击数量），并顺带自然回应弹幕，1到2句口语，不要念出中括号标签。";
  }
  if (hasSuperchat) {
    return "请优先热情认真地回应这条醒目留言观众并念出对方昵称，1到2句清晰亲切，不要念出中括号标签。";
  }
  if (batch.length > 1) {
    return "请像真人主播一样自然念到刚才一两条观众昵称并口语化回应弹幕，1到3句轻松互动，不要念出中括号标签。";
  }
  return "请像真人主播一样自然口语化回应刚才这条直播间弹幕，1到2句亲切有趣，不要念出中括号标签。";
}

export function pickDanmakuSayPriority(batch: DanmakuEvent[]): "superchat" | "gift" | "chat" | "enter" {
  if (batch.some((b) => b.danmakuType === "superchat")) return "superchat";
  if (batch.some((b) => b.danmakuType === "gift")) return "gift";
  if (batch.some((b) => b.danmakuType === "chat")) return "chat";
  return "enter";
}

/**
 * Bounded pending batch for live danmaku waiting to be spoken.
 * Overflow keeps the highest-priority items (interrupt/SC/gift) instead of dropping VIP events.
 */
export class PendingDanmakuQueue {
  private readonly items: DanmakuEvent[] = [];
  constructor(private readonly limit = PENDING_DANMAKU_LIMIT) {}

  get size(): number {
    return this.items.length;
  }

  get snapshot(): DanmakuEvent[] {
    return this.items;
  }

  push(item: DanmakuEvent): void {
    this.items.push(item);
    if (this.items.length > this.limit) {
      sortDanmakuByPriority(this.items);
      this.items.length = this.limit;
    }
  }

  findGiftCombo(user: string, giftKey: string): DanmakuEvent | undefined {
    return this.items.find(
      (p) =>
        p.danmakuType === "gift" &&
        p.user === user &&
        (p.gift || p.content).toLowerCase() === giftKey
    );
  }

  /** Returns up to `max` highest-priority items (sorts the queue in place first). */
  takeBatch(max = DANMAKU_BATCH_SIZE): DanmakuEvent[] {
    sortDanmakuByPriority(this.items);
    return this.items.splice(0, max);
  }

  clear(): void {
    this.items.length = 0;
  }
}

/** Maps text/danmaku content to a Vidu live gesture (type=9) when a Vidu session is active. */
export function inferViduActionFromText(
  rawText: string,
  source: "voice" | "danmaku" | "host"
): { text: string; priority: "high" | "normal"; source: string; tag: string } | null {
  const t = (rawText || "").trim();
  if (!t) return null;
  const prio: "high" | "normal" = source === "voice" ? "high" : "normal";

  // Direct voice director phrasing (e.g. "给我做个飞吻的动作", "对着镜头转个圈")
  if (source === "voice") {
    const customMatch =
      /(?:做个|做一个|给我做个|帮我做个|表演个|来个|做一下)([^，。！？,.!?]{2,18})(?:的动作|动作|一下)?/.exec(t) ||
      /对着镜头([^，。！？,.!?]{2,16})(?:一下)?/.exec(t);
    if (customMatch && customMatch[1]) {
      const phrase = customMatch[1].trim();
      if (phrase.length >= 2 && !/什么|怎么|为什么|这个|那个/.test(phrase)) {
        return { text: `面带微笑自然对着镜头${phrase}`, priority: "high", source: "voice", tag: phrase.slice(0, 8) };
      }
    }
  }

  // Common live gestures (natural voice & danmaku triggers)
  if (/比心|比个心|笔芯|爱心|飞吻/i.test(t)) {
    return { text: "开心微笑并向镜头双手比心", priority: prio, source, tag: "比心" };
  }
  if (/挥手|挥挥手|打招呼|招招手|哈喽|hello|拜拜|再见|晚上好|早安|你好呀|欢迎来到直播间/i.test(t)) {
    return { text: "面带微笑向镜头自然挥手打招呼", priority: prio, source, tag: "挥手" };
  }
  if (/点点头|点个头|点头|嗯嗯/i.test(t)) {
    return { text: "温柔微笑并自然地点头回应", priority: prio, source, tag: "点头" };
  }
  if (/摇摇头|摇头|摆摆手/i.test(t)) {
    return { text: "轻轻微笑着摇摇头", priority: prio, source, tag: "摇头" };
  }
  if (/笑一个|笑一下|微笑|甜笑|开心笑|露齿笑|smile/i.test(t)) {
    return { text: "温柔甜美地对着镜头灿烂微笑", priority: prio, source, tag: "微笑" };
  }
  if (/点赞|竖大拇指|竖个大拇指|666|真棒|赞一个|厉害/i.test(t)) {
    return { text: "笑着竖起大拇指点赞", priority: prio, source, tag: "点赞" };
  }
  if (/鼓掌|拍拍手|拍手|掌声|太好了|恭喜/i.test(t)) {
    return { text: "开心笑着轻拍双手鼓掌", priority: prio, source, tag: "鼓掌" };
  }
  if (/比耶|比个耶|剪刀手|拍照|截屏|茄子/i.test(t)) {
    return { text: "俏皮微笑比出剪刀手", priority: prio, source, tag: "比耶" };
  }
  if (/歪头|卖萌|眨眨眼|眨眼|wink|撒娇/i.test(t)) {
    return { text: "俏皮歪头眨眼微笑卖萌", priority: prio, source, tag: "卖萌" };
  }
  if (/鞠躬|致谢|感谢大家|谢谢大家|谢谢你的礼物/i.test(t)) {
    return { text: "礼貌微笑点头致谢", priority: prio, source, tag: "致谢" };
  }
  if (/思考|想一想|托腮/i.test(t)) {
    return { text: "微微托腮若有所思并轻微笑", priority: prio, source, tag: "思考" };
  }
  if (/抱拳|拱手/i.test(t)) {
    return { text: "开心微笑双手抱拳致意", priority: prio, source, tag: "抱拳" };
  }
  if (/举手|抬手/i.test(t)) {
    return { text: "自然微笑抬手向镜头示意", priority: prio, source, tag: "举手" };
  }
  return null;
}

export function inferViduActionFromDanmaku(
  batch: DanmakuEvent[]
): { text: string; priority: "high" | "normal"; source: string; tag?: string } | null {
  for (const item of batch) {
    if (item.danmakuType === "gift") {
      return { text: "开心微笑并向镜头双手比心感谢", priority: "high", source: "gift", tag: "礼物比心" };
    }
    if (item.danmakuType === "superchat") {
      return { text: "惊喜微笑并向镜头认真点头致谢", priority: "high", source: "superchat", tag: "SC致谢" };
    }
  }
  for (const item of batch) {
    const matched = inferViduActionFromText(item.content || "", "danmaku");
    if (matched) return matched;
  }
  if (batch.some((item) => item.danmakuType === "enter")) {
    return { text: "面带微笑向新进场观众轻轻挥手欢迎", priority: "normal", source: "enter", tag: "迎宾挥手" };
  }
  return null;
}
