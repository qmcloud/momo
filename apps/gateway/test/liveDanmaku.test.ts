import test from "node:test";
import assert from "node:assert/strict";
import {
  DANMAKU_BATCH_SIZE,
  PENDING_DANMAKU_LIMIT,
  PendingDanmakuQueue,
  createDanmakuNormalizer,
  danmakuPriorityRank,
  formatDanmakuLine,
  formatDanmakuSpeech,
  inferViduActionFromDanmaku,
  inferViduActionFromText,
  pickDanmakuDirective,
  pickDanmakuSayPriority,
  sortDanmakuByPriority,
} from "../src/live/danmaku.js";
import type { DanmakuEvent, DanmakuType } from "@momo/protocol";

function makeDanmaku(partial: Partial<DanmakuEvent> & { user?: string } = {}): DanmakuEvent {
  return {
    id: partial.id ?? `dm-${Math.random().toString(36).slice(2)}`,
    ts: partial.ts ?? Date.now(),
    user: partial.user ?? "观众A",
    content: partial.content ?? "主播好",
    danmakuType: (partial.danmakuType ?? "chat") as DanmakuType,
    gift: partial.gift,
    count: partial.count,
    source: partial.source ?? "webhook",
    interrupt: partial.interrupt,
    status: partial.status ?? "queued",
  };
}

test("normalizer unwraps nested data and normalizes douyin events", () => {
  const normalize = createDanmakuNormalizer(() => 1_000_000);
  const chat = normalize({ method: "chatMessage", data: { nickname: "小李", content: "你好" } });
  assert.equal(chat.skip, undefined);
  assert.equal(chat.user, "小李");
  assert.equal(chat.content, "你好");
  assert.equal(chat.danmakuType, "chat");

  const gift = normalize({ method: "giftMessage", data: { nickname: "榜一", gift: { name: "小心心", count: 3 } } });
  assert.equal(gift.danmakuType, "gift");
  assert.equal(gift.gift, "小心心");
  assert.equal(gift.count, 3);

  const sc = normalize({ method: "superchat", data: { nickname: "体验官", content: "加油" } });
  assert.equal(sc.danmakuType, "superchat");

  const enter = normalize({ method: "memberMessage", data: { nickname: "新朋友" } });
  assert.equal(enter.danmakuType, "enter");

  const social = normalize({ method: "socialMessage", data: { nickname: "粉丝", content: "刚刚关注了主播" } });
  assert.equal(social.danmakuType, "chat");
  assert.equal(social.content, "刚刚关注了主播");
});

test("normalizer skips handshake/room stats and throttles like floods", () => {
  let clock = 100_000;
  const normalize = createDanmakuNormalizer(() => clock);

  assert.equal(normalize({ method: "roomUserSeq" }).skip, true);
  assert.equal(normalize({ method: "controlMessage" }).skip, true);
  assert.equal(normalize({}).skip, true);

  const firstLike = normalize({ method: "likeMessage", data: { nickname: "铁粉", count: 12 } });
  assert.equal(firstLike.skip, undefined);
  assert.match(firstLike.content, /12/);
  assert.equal(firstLike.source, "douyin");

  // Within 15s -> throttled
  clock += 5_000;
  assert.equal(normalize({ method: "likeMessage", data: { nickname: "铁粉", count: 1 } }).skip, true);

  // After 15s -> allowed again
  clock += 11_000;
  assert.equal(normalize({ method: "likeMessage", data: { nickname: "铁粉", count: 1 } }).skip, undefined);

  // force bypasses throttle
  clock += 1_000;
  assert.equal(normalize({ method: "likeMessage", data: { nickname: "铁粉", count: 2 }, force: true }).skip, undefined);
});

test("priority ranking orders interrupt > superchat > gift > chat > enter", () => {
  const enter = makeDanmaku({ danmakuType: "enter", ts: 1 });
  const chat = makeDanmaku({ danmakuType: "chat", ts: 2 });
  const gift = makeDanmaku({ danmakuType: "gift", ts: 3, gift: "比心", count: 2 });
  const sc = makeDanmaku({ danmakuType: "superchat", ts: 4, content: "打 call" });
  const interrupt = makeDanmaku({ danmakuType: "enter", ts: 5, interrupt: true });

  assert.deepEqual(
    [enter, chat, gift, sc, interrupt].map(danmakuPriorityRank),
    [0, 1, 2, 3, 4]
  );

  const sorted = sortDanmakuByPriority([enter, chat, gift, sc, interrupt]);
  assert.deepEqual(
    sorted.map((d) => d.ts),
    [5, 4, 3, 2, 1]
  );

  // Same tier keeps oldest first
  const older = makeDanmaku({ danmakuType: "chat", ts: 10 });
  const newer = makeDanmaku({ danmakuType: "chat", ts: 20 });
  assert.deepEqual(
    sortDanmakuByPriority([newer, older]).map((d) => d.ts),
    [10, 20]
  );
});

test("formatDanmakuLine / formatDanmakuSpeech render every danmaku type", () => {
  const gift = makeDanmaku({ user: "大哥", danmakuType: "gift", gift: "浪漫比心", count: 3 });
  assert.match(formatDanmakuLine(gift), /浪漫比心/);
  assert.match(formatDanmakuLine(gift), /3 个/);
  assert.equal(formatDanmakuSpeech(gift), "谢谢大哥送出的3 个浪漫比心");

  const helper = makeDanmaku({ user: "阿明", danmakuType: "enter" });
  assert.match(formatDanmakuLine(helper), /进入了直播间/);
  assert.equal(formatDanmakuSpeech(helper), "阿明欢迎来到直播间");

  const sc = makeDanmaku({ user: "老板", danmakuType: "superchat", content: "讲个笑话" });
  assert.match(formatDanmakuLine(sc), /醒目留言/);
  assert.equal(formatDanmakuSpeech(sc), "感谢老板的醒目留言：讲个笑话");

  const chat = makeDanmaku({ user: "小美", danmakuType: "chat", content: "你好可爱" });
  assert.match(formatDanmakuLine(chat), /直播间弹幕/);
  assert.equal(formatDanmakuSpeech(chat), "回复小美：你好可爱");
});

test("pickDanmakuDirective / pickDanmakuSayPriority prefer gift and superchat", () => {
  const chat = makeDanmaku({ danmakuType: "chat" });
  const gift = makeDanmaku({ danmakuType: "gift", gift: "比心" });
  const sc = makeDanmaku({ danmakuType: "superchat", content: "demo" });
  const enter = makeDanmaku({ danmakuType: "enter" });

  assert.match(pickDanmakuDirective([gift, sc]), /送礼物/);
  assert.match(pickDanmakuDirective([sc, chat]), /醒目留言/);
  assert.match(pickDanmakuDirective([chat, chat]), /一两条/);
  assert.match(pickDanmakuDirective([chat]), /这条直播间弹幕/);

  assert.equal(pickDanmakuSayPriority([gift, sc]), "superchat");
  assert.equal(pickDanmakuSayPriority([gift, chat]), "gift");
  assert.equal(pickDanmakuSayPriority([chat, enter]), "chat");
  assert.equal(pickDanmakuSayPriority([enter]), "enter");
});

test("PendingDanmakuQueue bounds size, keeps VIP items and batches oldest-first", () => {
  const queue = new PendingDanmakuQueue(4);
  for (let i = 0; i < 4; i++) {
    queue.push(makeDanmaku({ id: `chat-${i}`, danmakuType: "chat", ts: i }));
  }
  queue.push(makeDanmaku({ id: "enter-99", danmakuType: "enter", ts: 99 }));
  assert.equal(queue.size, 4);
  // enter has lowest priority and gets evicted
  assert.equal(queue.snapshot.some((d) => d.id === "enter-99"), false);

  queue.push(makeDanmaku({ id: "sc-100", danmakuType: "superchat", ts: 100, content: "SC" }));
  assert.equal(queue.size, 4);
  // newest chat (lowest priority, latest ts) evicted in favour of SC
  assert.equal(queue.snapshot.some((d) => d.id === "chat-3"), false);
  assert.equal(queue.snapshot.some((d) => d.id === "sc-100"), true);

  const batch = queue.takeBatch(2);
  assert.equal(batch.length, 2);
  assert.equal(batch[0].id, "sc-100");
  assert.equal(batch[1].id, "chat-0");
  assert.equal(queue.size, 2);

  queue.clear();
  assert.equal(queue.size, 0);
});

test("PendingDanmakuQueue defaults and gift combo lookup", () => {
  const queue = new PendingDanmakuQueue();
  assert.equal(PENDING_DANMAKU_LIMIT, 16);
  assert.equal(DANMAKU_BATCH_SIZE, 4);

  for (let i = 0; i < 20; i++) {
    queue.push(makeDanmaku({ id: `c-${i}`, danmakuType: "chat", ts: i }));
  }
  assert.equal(queue.size, 16);
  assert.equal(queue.takeBatch().length, 4);

  queue.push(makeDanmaku({ id: "gift-1", user: "大哥", danmakuType: "gift", gift: "小心心", count: 1, ts: 50 }));
  const found = queue.findGiftCombo("大哥", "小心心");
  assert.equal(found?.id, "gift-1");
  assert.equal(queue.findGiftCombo("大哥", "跑车"), undefined);
  assert.equal(queue.findGiftCombo("别人", "小心心"), undefined);
});

test("inferViduActionFromText maps gestures and voice director phrasing", () => {
  assert.equal(inferViduActionFromText("", "voice"), null);
  assert.equal(inferViduActionFromText("今天天气不错", "danmaku"), null);

  const heart = inferViduActionFromText("给大家比个心", "danmaku");
  assert.equal(heart?.tag, "比心");
  assert.equal(heart?.priority, "normal");

  const wave = inferViduActionFromText("挥挥手", "voice");
  assert.equal(wave?.tag, "挥手");
  assert.equal(wave?.priority, "high");

  const custom = inferViduActionFromText("给我做个飞吻的动作", "voice");
  assert.match(custom?.tag ?? "", /飞吻/);
  assert.match(custom?.text ?? "", /飞吻/);
});

test("inferViduActionFromDanmaku prioritizes gift/superchat then enter", () => {
  const gift = makeDanmaku({ danmakuType: "gift", gift: "比心" });
  const sc = makeDanmaku({ danmakuType: "superchat", content: "hi" });
  const enter = makeDanmaku({ danmakuType: "enter" });
  const chat = makeDanmaku({ danmakuType: "chat", content: "点赞" });

  assert.equal(inferViduActionFromDanmaku([gift])?.source, "gift");
  assert.equal(inferViduActionFromDanmaku([sc])?.source, "superchat");
  assert.equal(inferViduActionFromDanmaku([chat])?.tag, "点赞");
  assert.equal(inferViduActionFromDanmaku([enter])?.source, "enter");
  assert.equal(inferViduActionFromDanmaku([makeDanmaku({ danmakuType: "chat", content: "嗯" })]), null);
});
