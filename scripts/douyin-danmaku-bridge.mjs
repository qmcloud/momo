#!/usr/bin/env node
/**
 * Momo Douyin Live Danmaku Bridge v2 (zero external dependencies, Node >= 22)
 *
 * Modes:
 *   1. Smoke test (verifies Momo /api/danmaku handles Douyin Webcast + dycast schemas):
 *      node scripts/douyin-danmaku-bridge.mjs --test
 *
 *   2. Print upgraded Browser Console Bridge v2 for your OWN logged-in Douyin Live Room
 *      (live.douyin.com / anchor.douyin.com) — handles viewer badges, nested spans,
 *      virtual-scroll recycling, no-colon layouts, emoji <img alt>, and debug logging:
 *      node scripts/douyin-danmaku-bridge.mjs --browser-snippet
 *
 *   3. Relay from any local WebSocket danmaku listener (dycast / DouyinLiveWebFetcher /
 *      cyber-xiaoya-danmaku) to Momo Gateway:
 *      node scripts/douyin-danmaku-bridge.mjs --ws ws://127.0.0.1:8888
 *
 * Optional flags:
 *   --gateway http://127.0.0.1:8787
 */

const args = process.argv.slice(2);
const getFlag = (name, fallback = "") => {
  const idx = args.indexOf(name);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
};
const hasFlag = (name) => args.includes(name);

const GATEWAY = getFlag("--gateway", process.env.MOMO_GATEWAY_URL || "http://127.0.0.1:8787").replace(/\/+$/, "");
const ENDPOINT = `${GATEWAY}/api/danmaku`;
const API_TOKEN = (getFlag("--token", process.env.MOMO_API_TOKEN || "")).trim();
const AUTH_HEADERS = API_TOKEN ? { Authorization: `Bearer ${API_TOKEN}` } : {};

async function postDanmaku(payload) {
  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${JSON.stringify(data)}`);
  }
  return data;
}

function printBrowserSnippet() {
  const snippet = `
// === Momo 抖音实况弹幕控制台转发器 v2（支持观众灯牌/等级/拆分子节点/虚拟滚动/中控台） ===
// 用法：在自己登录的 live.douyin.com 直播间页 或 anchor.douyin.com 主播中控台按 F12 -> Console 粘贴回车
(() => {
  const ENDPOINT = ${JSON.stringify(ENDPOINT)};
  const TOKEN = ${JSON.stringify(API_TOKEN)};
  const AUTH_HEADERS = TOKEN ? { Authorization: "Bearer " + TOKEN } : {};
  const DEBUG = true; // 设为 false 可关闭控制台调试日志
  const seenKeys = new Set();
  const seenQueue = [];
  const remember = (key) => {
    if (seenKeys.has(key)) return false;
    seenKeys.add(key);
    seenQueue.push(key);
    if (seenQueue.length > 600) {
      const old = seenQueue.shift();
      if (old) seenKeys.delete(old);
    }
    return true;
  };

  const extractTextWithEmoji = (node) => {
    if (!node) return "";
    let out = "";
    const walk = (n) => {
      if (n.nodeType === 3) {
        out += n.nodeValue || "";
      } else if (n.nodeType === 1) {
        const tag = n.tagName;
        if (tag === "IMG") {
          const alt = (n.getAttribute("alt") || "").trim();
          if (alt && alt.length <= 12 && !/^http/i.test(alt)) out += alt;
        } else if (tag !== "SCRIPT" && tag !== "STYLE" && tag !== "BUTTON") {
          for (const c of n.childNodes) walk(c);
          if (tag === "DIV" || tag === "P" || tag === "BR" || tag === "LI") out += " ";
        }
      }
    };
    walk(node);
    return out.replace(/\\s+/g, " ").trim();
  };

  const cleanUserName = (raw) => {
    return (raw || "")
      .replace(/^(?:LV\\.?\\d+|\\d{1,3}|铁粉|超粉|房管|主播|嘉宾|贵宾|粉丝团|荣誉|\\[[^\\]]{1,8}\\])\\s*/gi, "")
      .replace(/^(?:LV\\.?\\d+|\\d{1,3}|铁粉|超粉|房管|主播|嘉宾|贵宾|粉丝团|荣誉|\\[[^\\]]{1,8}\\])\\s*/gi, "")
      .replace(/[：:]+$/, "")
      .trim()
      .slice(0, 32);
  };

  const send = (payload) => {
    if (DEBUG) {
      console.log("%c[Momo ✓ 转发]", "color:#34d399;font-weight:bold", payload.danmakuType, payload.user, "->", payload.content || payload.gift || "");
    }
    fetch(ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
      body: JSON.stringify({ ...payload, source: "douyin-web-v2" }),
    }).catch((e) => console.warn("[Momo 转发失败]", e));
  };

  const parseItemElement = (el) => {
    if (!el || el.nodeType !== 1) return;
    const rawText = extractTextWithEmoji(el);
    if (!rawText || rawText.length < 2 || rawText.length > 320) return;
    // Ignore obvious UI chrome / system notices
    if (/^(?:欢迎来到直播间|抖音严禁|发送|说点什么|点击|关注主播|本场点赞)/.test(rawText)) return;

    // 1. Gift message
    const giftMatch = rawText.match(/^(.{1,48}?)\\s*送出了?\\s*(.+?)(?:\\s*[×xX*]\\s*(\\d+))?$/);
    if (giftMatch) {
      const user = cleanUserName(giftMatch[1]) || "直播间观众";
      const gift = giftMatch[2].trim().slice(0, 40);
      const count = Number(giftMatch[3] || 1);
      if (remember("gift:" + rawText)) {
        send({ danmakuType: "gift", user, gift, count, content: gift });
      }
      return;
    }

    // 2. Enter room message
    const enterMatch = rawText.match(/^(.{1,48}?)\\s*(?:来了|进入了直播间|加入了直播间)$/);
    if (enterMatch) {
      const user = cleanUserName(enterMatch[1]) || "新进观众";
      if (remember("enter:" + user + ":" + Math.floor(Date.now() / 10000))) {
        send({ danmakuType: "enter", user, content: "进入直播间" });
      }
      return;
    }

    // 3. Structured child extraction (works on live.douyin.com viewer items WITH badges & anchor.douyin.com 2-node items)
    const nameEl = el.querySelector(
      '[class*="u2"], [class*="user-name"], [class*="userName"], [class*="nickname"], [class*="nick-name"], [data-e2e*="user"]'
    );
    const contentEl = el.querySelector(
      '[class*="content-with-emoji"], [class*="chat-content"], [class*="comment-content"], [class*="msg-content"], [class*="message-content"], [data-e2e*="content"]'
    );
    if (nameEl && contentEl && nameEl !== contentEl) {
      const user = cleanUserName(extractTextWithEmoji(nameEl)) || "直播间观众";
      const content = extractTextWithEmoji(contentEl).replace(/^[：:]\\s*/, "").trim();
      if (content && remember("chat:" + user + ":" + content)) {
        send({ danmakuType: "chat", user, content });
      }
      return;
    }

    // 4. Generous colon split (handles badges/levels before nickname, up to 48 chars before colon)
    const colonIdx = rawText.search(/[：:]/);
    if (colonIdx > 0 && colonIdx <= 48) {
      const left = rawText.slice(0, colonIdx).trim();
      const right = rawText.slice(colonIdx + 1).trim();
      if (right && !/^\\d{2}:\\d{2}/.test(rawText)) {
        const user = cleanUserName(left) || "直播间观众";
        if (remember("chat:" + user + ":" + right)) {
          send({ danmakuType: "chat", user, content: right });
        }
        return;
      }
    }
  };

  const ITEM_SELECTOR = [
    '[class*="webcast-chatroom___item"]',
    '[class*="webcast-chatroom___enter-done"]',
    '[class*="webcast-chatroom___items"] > div',
    '[class*="webcast-chatroom___list"] > div',
    '[data-e2e="chat-list"] > div',
    '[data-e2e="chat-item"]',
    '[data-e2e="comment-item"]',
    '[class*="chat-item"]',
    '[class*="comment-item"]',
    '[class*="danmaku-item"]',
    '[class*="message-item"]',
  ].join(",");

  const CHAT_CONTAINER_SELECTOR = [
    '[class*="webcast-chatroom___items"]',
    '[class*="webcast-chatroom___list"]',
    '[class*="webcast-chatroom"]',
    '[data-e2e="chat-list"]',
    '[class*="chat-list"]',
    '[class*="comment-list"]',
  ].join(",");

  const isInsideChatContainer = (el) => Boolean(el && el.closest && el.closest(CHAT_CONTAINER_SELECTOR));

  const scanAll = (skipInitial = false) => {
    const docs = [document];
    for (const ifr of Array.from(document.querySelectorAll("iframe"))) {
      try {
        if (ifr.contentDocument) docs.push(ifr.contentDocument);
      } catch {}
    }
    let found = 0;
    for (const doc of docs) {
      const nodes = doc.querySelectorAll(ITEM_SELECTOR);
      found += nodes.length;
      for (const el of Array.from(nodes)) {
        const raw = extractTextWithEmoji(el);
        if (!raw) continue;
        if (skipInitial) {
          remember("init:" + raw);
          // Also seed exact chat/gift/enter keys so old history isn't replayed on startup
          const cIdx = raw.search(/[：:]/);
          if (cIdx > 0 && cIdx <= 48) {
            remember("chat:" + (cleanUserName(raw.slice(0, cIdx)) || "直播间观众") + ":" + raw.slice(cIdx + 1).trim());
          }
          remember("gift:" + raw);
          continue;
        }
        parseItemElement(el);
      }
    }
    return found;
  };

  // Cleanup previous instance if pasted again
  if (window.__momoStopBridge) window.__momoStopBridge();

  const initialCount = scanAll(true);
  const obs = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.type === "characterData" && m.target?.parentElement) {
        const item = m.target.parentElement.closest?.(ITEM_SELECTOR);
        if (item) parseItemElement(item);
      }
      for (const n of m.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (n.matches?.(ITEM_SELECTOR)) {
          parseItemElement(n);
        } else {
          const nested = n.querySelectorAll?.(ITEM_SELECTOR);
          if (nested && nested.length > 0) {
            for (const item of Array.from(nested)) parseItemElement(item);
          } else {
            const parentItem = n.closest?.(ITEM_SELECTOR);
            if (parentItem) {
              parseItemElement(parentItem);
            } else if (isInsideChatContainer(n)) {
              // Fallback for obfuscated CSS module rows inside the chatroom container
              parseItemElement(n);
            }
          }
        }
      }
    }
  });
  obs.observe(document.body, { childList: true, subtree: true, characterData: true });
  const sweepTimer = setInterval(() => scanAll(false), 600);

  window.__momoStopBridge = () => {
    obs.disconnect();
    clearInterval(sweepTimer);
    console.log("[Momo] 弹幕监听已停止");
  };
  window.__momoDump = () => {
    const items = Array.from(document.querySelectorAll(ITEM_SELECTOR)).slice(-5);
    console.log("[Momo Dump] 命中节点数:", items.length);
    items.forEach((el, i) => console.log(i, el.className, "=>", extractTextWithEmoji(el), el));
  };

  console.log(
    "%c[Momo v2] 抖音弹幕监听已启动 -> " + ENDPOINT + "（已忽略历史 " + initialCount + " 条；运行 __momoDump() 可查看最近 5 条原始结构）",
    "color:#22d3ee;font-weight:bold"
  );
})();
`.trim();
  console.log(snippet);
}

async function runSmokeTest() {
  console.log(`[douyin-bridge] Testing Douyin Webcast + dycast payloads against ${ENDPOINT} ...`);
  const samples = [
    { method: "WebcastMemberMessage", user: { nickname: "晚风测试员" }, source: "douyin-test" },
    { method: "WebcastChatMessage", user: { nickname: "榜一老粉" }, content: "主播你好呀，今天推流画质真清晰！", source: "douyin-test" },
    { method: "WebcastGiftMessage", user: { nickname: "榜一大哥" }, giftName: "小心心", repeat_count: 5, source: "douyin-test" },
    { type: "comment", data: { user: { name: "dycast观众" }, content: "这套全双工反应好快！" }, source: "dycast-test" },
    { type: "gift", data: { user: { name: "dycast大哥" }, gift: { name: "浪漫比心", count: 3 } }, source: "dycast-test" },
  ];
  for (const s of samples) {
    const res = await postDanmaku(s);
    console.log(`  ✓ ${s.method || s.type} ->`, JSON.stringify(res));
    await new Promise((r) => setTimeout(r, 150));
  }
  console.log("[douyin-bridge] Smoke test passed!");
}

async function runWsRelay(wsUrl) {
  console.log(`[douyin-bridge] Connecting local WS source ${wsUrl} -> ${ENDPOINT}`);
  const connect = () => {
    const ws = new WebSocket(wsUrl);
    ws.addEventListener("open", () => {
      console.log(`[douyin-bridge] Connected to ${wsUrl}`);
    });
    ws.addEventListener("message", async (ev) => {
      try {
        const raw = typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString("utf-8");
        const parsed = JSON.parse(raw);
        const res = await postDanmaku({ ...parsed, source: parsed.source || "douyin-ws" });
        if (res.acceptedCount > 0) {
          console.log(`[douyin-bridge] forwarded -> id=${res.id} status=${res.status}`);
        }
      } catch (err) {
        console.warn("[douyin-bridge] skip message:", err instanceof Error ? err.message : String(err));
      }
    });
    ws.addEventListener("close", () => {
      console.warn("[douyin-bridge] WS closed, reconnecting in 3s...");
      setTimeout(connect, 3000);
    });
    ws.addEventListener("error", (err) => {
      console.warn("[douyin-bridge] WS error:", err?.message || "connection error");
    });
  };
  connect();
}

if (hasFlag("--browser-snippet")) {
  printBrowserSnippet();
} else if (hasFlag("--test")) {
  await runSmokeTest();
} else if (getFlag("--ws")) {
  await runWsRelay(getFlag("--ws"));
} else {
  console.log(`Momo Douyin Danmaku Bridge v2

Usage:
  node scripts/douyin-danmaku-bridge.mjs --test
  node scripts/douyin-danmaku-bridge.mjs --browser-snippet
  node scripts/douyin-danmaku-bridge.mjs --ws ws://127.0.0.1:8888 [--gateway http://127.0.0.1:8787] [--token <MOMO_API_TOKEN>]

When the gateway runs with MOMO_API_TOKEN set, pass it via --token or the
MOMO_API_TOKEN environment variable.
`);
}
