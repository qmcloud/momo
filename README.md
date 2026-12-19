<div align="center">

# Momo

**开源本地全双工 AI 数字人工作台与国内外直播平台**

[![Local GPU](https://img.shields.io/badge/Local%20GPU-RTX%204090%20%2F%205090-16a34a?style=for-the-badge)](https://github.com/qmcloud/momo)
[![Zero API Cost](https://img.shields.io/badge/API%20Cost-0%20%E8%B4%B9%E7%94%A8-0ea5e9?style=for-the-badge)](https://github.com/qmcloud/momo)
[![License: MIT](https://img.shields.io/badge/License-MIT-22c55e?style=for-the-badge)](./LICENSE)
[![Agent Skill](https://img.shields.io/badge/Agent%20Skill-momo-8b5cf6?style=for-the-badge)](#开源-agent-skill)

<br />

[核心亮点](#核心亮点) · [系统架构](#系统架构) · [准备工作](#模型与准备工作) · [快速上手](#快速上手) · [本地 GPU 部署](#本地-gpu-部署rtx-4090--5090) · [抖音开播与弹幕](#弹幕-webhook-与-rtmp-直播推流) · [开源 Agent Skill](#开源-agent-skill) · [仓库结构](#仓库结构) · [交流群](#交流群)

</div>

> **一张 RTX 4090 / 5090 显卡跑通全链路**：本地完成 VAD → ASR → LLM → TTS → 数字人渲染，不需要任何云端 API Key，**0 调用费用、0 积分消耗**。一套代码同时支持 **1V1 实时视频陪伴** 与 **数字人直播间**（`/stage` 纯净播控 + `/admin` 独立导播 + 原生 RTMP 推流 + 弹幕/礼物/SC 互动）。

---

## 核心亮点

- **4090 / 5090 本地显卡推理**：`localAvatar` 内核在单卡 RTX 4090（24GB）或 RTX 5090（32GB）上端到端跑 Vidu S3 / SenseNova-Realita H3 原生引擎，输出 H.264 + AAC fMP4，音视频与人设数据全部留在本机；
- **0 费用运行**：无 Token 账单、无按次计费，不配置任何云端 Key 即可完成 1V1 视频陪伴与 24 小时数字人直播；弹幕口播可接本地 OpenAI 兼容 LLM，超时自动回退模板；
- **1V1 实时口型**：SoulX-FlashHead 1.3B（Lite / Pro）仅推理 `448×448` 头颈区域并原图无缝贴回，4090 上 70–96 FPS；
- **双屏直播间**：`/stage` 9:16 伴侣窗 + `/admin` 独立导播台，内置弹幕/礼物/SC 优先级队列、礼物连击合并、冷场暖场、导演口播与 RTMP 推流；
- **低延迟播放双栈**：默认 WS fMP4 + 浏览器 MSE，可选 LiveKit SFU；
- **合规与安全内建**：保留 `Vidu S3 · AI 合成` 署名水印与直播「AI 合成内容」角标；`MOMO_API_TOKEN` 一行开启 `/api/*` 与 WS 鉴权。

---

## 系统架构

```mermaid
flowchart LR
  subgraph Web["Browser Studio (apps/web · React 19 + Vite)"]
    MIC["16kHz AudioWorklet<br/>Mic Capture"]
    PLAY["MSE / LiveKit Player<br/>fMP4 Playback"]
    UI["1V1 Phone UI &<br/>Douyin Live Stage"]
  end

  subgraph GW["Local Gateway (apps/gateway · Node/TS :8787)"]
    HUB["localAvatarHub<br/>BIN_TAG 0x40 Fan-out"]
    DM["Live Danmaku Queue<br/>Gift Coalescer + Cold Warmup"]
    LK["LiveKit JWT<br/>Optional SFU"]
  end

  subgraph GPU["Local GPU (RTX 4090 24GB / RTX 5090 32GB)"]
    BRIDGE["localAvatar bridge :8894<br/>VAD → ASR → LLM → TTS"]
    ENG["Vidu S3 / SenseNova-Realita H3<br/>H.264 + AAC fMP4"]
    FH["SoulX-FlashHead 1.3B<br/>1V1 Lip-Sync :8790"]
  end

  EXT["External Danmaku<br/>POST /api/danmaku"] --> DM
  MIC --> HUB
  DM --> HUB
  UI <--> HUB
  HUB <--> BRIDGE
  BRIDGE <--> ENG
  HUB --> FH
  HUB --> PLAY
  LK -.-> PLAY
  ENG -.->|Optional RTMP Push| RTMP["RTMP Live Platform<br/>Douyin / Bilibili / YouTube"]
```

### 工程关键设计
- **单卡本地部署**：bridge 只绑 `127.0.0.1:8894`，经 SSH 隧道或 Tailscale 回传本机网关；4090（24GB）用 `288x2 / 384x2`，5090（32GB）可上 `384x2 / 480x2`；
- **按需开关 GPU 会话**：首个 `session.start` 的 WS 持有租约，最后订阅者退出后按 `LOCAVATAR_SUBSCRIBER_GRACE_MS` 宽限释放显存；
- **原图无缝贴回（`auto-paste`）**：仅推理 `448×448` 头颈区域并附带 `pasteBox` 校准贴回高清原图，带宽降低约 75%；
- **严格隔离**：所有密钥只存于本地 `.env`，绝不进入浏览器端；开启 `MOMO_API_TOKEN` 后所有 `/api/*` 与 WS 升级需带 Bearer / `?token=`。

---

## 模型与准备工作

### 1. 基础运行环境
- **Node.js ≥ 22** 与 **pnpm**（`npm i -g pnpm`）
- **Chrome / Edge 最新版**（需支持 `AudioWorklet` 与 `WebCodecs`）
- **Linux GPU 主机 + 单卡 RTX 4090（24GB）或 RTX 5090（32GB）**，CUDA 12.8（`provision.sh` 自动建 `torch==2.8.0(cu128)` 环境）
- 建议测试时**佩戴耳机**，可避免扬声器回声干扰

### 2. 模型与运行时清单

| 模块 | 模型 / 运行时 | 必需性 | 用途 |
| :--- | :--- | :---: | :--- |
| **localAvatar 数字人内核** | localAvatar（`vidu_generate --live-worker` / `h3_stream_daemon`）+ 内置 VAD/ASR/TTS | **4090/5090 本地运行** | 端到端生成数字人视频，输出 H.264 + AAC fMP4（WS 或 LiveKit）；部署见 [docs/LOCAVATAR_GPU_GUIDE.md](./docs/LOCAVATAR_GPU_GUIDE.md) |
| **1V1 实时口型驱动** | SoulX-FlashHead 1.3B（Lite / Pro）+ `wav2vec2-base-960h` | 可选（可先用内置 Mock） | 4090 Lite 70–96 FPS（RTF ~0.35）、5090 Pro/Lite 实时驱动静态人像；部署见 [docs/COMPSHARE_CODEX_GUIDE.md](./docs/COMPSHARE_CODEX_GUIDE.md) |
| **可选 LLM** | 任意 OpenAI 兼容接口（本地 vLLM / Ollama 均可） | 可选 | `LOCAVATAR_LLM_*` 合成弹幕/礼物口播与人设回复，未配置或超时回退模板 |
| **零 GPU Mock** | `apps/mock-avatar` | 可选 | 无显卡时占位预览界面与弹幕管线，不消耗算力 |

---

## 快速上手

### 1. 克隆项目并安装依赖

```bash
git clone https://github.com/qmcloud/momo.git
cd momo
pnpm install
cp .env.example .env
```

### 2. 填写 `.env` 配置

本地 0 费用模式只需关注以下配置（其余保持默认）：

```env
# 数字人内核：使用本地 GPU 上的 localAvatar
BRAIN_BACKEND=locavatar
BRAIN_BACKEND_1V1=locavatar
BRAIN_BACKEND_LIVE=locavatar
TRANSPORT=ws

# 本地 GPU bridge（仅绑 127.0.0.1:8894，通过 SSH 隧道访问）
LOCAVATAR_BRIDGE_URL=http://127.0.0.1:8894
LOCAVATAR_BRIDGE_TOKEN=
LOCAVATAR_LANGUAGE=zh
LOCAVATAR_ENGINE=vidu
# RTX 4090 (24GB): 288x2 / 384x2；RTX 5090 (32GB): 384x2 / 480x2
LOCAVATAR_SIZE=384x2
LOCAVATAR_LIVE_USE_LLM=true

# 可选：本地/自建 OpenAI 兼容 LLM（留空自动回退模板）
LOCAVATAR_LLM_ENDPOINT=
LOCAVATAR_LLM_MODEL=
LOCAVATAR_LLM_API_KEY=

# 本地网关与 1V1 口型服务
GATEWAY_PORT=8787
AVATAR_WS_URL=ws://127.0.0.1:8790/ws
AVATAR_DEFAULT_IMAGE=avatar-streamer-host.png

# 公网 / 非 loopback 部署建议开启鉴权与 Origin 白名单
MOMO_API_TOKEN=
MOMO_ALLOWED_ORIGINS=http://127.0.0.1:5173,http://localhost:5173
```

### 3. 启动工作台

- **无显卡预览（可选）**：`pnpm dev` 拉起网关 + Mock 渲染 + 前端，打开 `http://127.0.0.1:5173` 调试界面与弹幕管线；
- **接入本地 4090/5090**：先在 GPU 主机按下一节部署 `localAvatar` bridge（与可选 SoulX-FlashHead），在本机建立 SSH 隧道后执行：

```bash
pnpm dev:5090
```

浏览器打开 `http://127.0.0.1:5173`：
1. 顶部切换到 **「📡 抖音风直播间」**，`/stage` 专供抖音直播伴侣/OBS 采集（9:16 + AI 合成角标），`/admin` 用于导播发口播、控动作与看弹幕；
2. 弹幕可直接 `POST /api/danmaku` 或接入 `ws://127.0.0.1:8787/ws/dycast`；
3. 推流可走 GPU 侧 FFmpeg 直推（`POST /api/locavatar/rtmp`）或「全屏沉浸模式」OBS 采集。

---

## 本地 GPU 部署（RTX 4090 / 5090）

### 1. 在 Linux GPU 主机部署 localAvatar bridge（RTX 5090 32GB 为目标卡，兼容 4090）

- 完整部署、补丁、Stage 0 验收门禁与排障见 [docs/LOCAVATAR_GPU_GUIDE.md](./docs/LOCAVATAR_GPU_GUIDE.md) 与 [server/locavatar-server/README.md](./server/locavatar-server/README.md)；
- 固定上游 commit 后执行 `provision.sh`（克隆、应用 5 个内核补丁、建 `torch==2.8.0(cu128)` venv、CMake/Ninja 构建 Vidu S3 + H3、下载模型），再执行 `run_bridge.sh` 启动（强制只绑 `127.0.0.1:8894`）；版本由 `versions.lock` 锁定，已完成阶段写入 `${WORK_DIR}/.provision` 时间戳实现幂等重跑（`--force` 重做）；也可用 `server/locavatar-server/Dockerfile`（CUDA 12.8 devel→runtime，模型挂载卷 + `HEALTHCHECK`）与 `deploy/locavatar-bridge.service`（systemd 模板）；
- 内核补丁（`server/locavatar-server/patches/`）：`0001-say.patch`（`say(text)` 文本驱动回合 + 优先级队列/打断，直播弹幕与口播必需）、`0002-persona.patch`（`system_prompt`/`history_limit` 透传）、`0003-session-auth.patch`（`/api/avatar-live/session/close`、status 字段、`--token` 鉴权、409 清理）、`0004-rtmp.patch`（`ffmpeg -c copy` RTMP tee）、`0005-runtime-hardening.patch`（RTMP 异步有界队列 + 掉线重启、tee 会话解耦、`say` 队列上限 16 + `say_dropped`、token 常量时间比较且仅走 header）；
- 用 `python3 server/locavatar-server/verify_locavatar.py --assert-auth --http-say` 校验 status/fMP4/帧率/TTFF/`say()`/会话释放/鉴权；
- 严禁公网放行 8894：本机通过 `ssh -N -L 8787:127.0.0.1:8787 -L 8790:127.0.0.1:8790 -L 8894:127.0.0.1:8894 root@<GPU_HOST>` 或 Tailscale 访问。

### 2. 1V1 实时口型（SoulX-FlashHead）

1. 按照 [docs/COMPSHARE_CODEX_GUIDE.md](./docs/COMPSHARE_CODEX_GUIDE.md) 在 GPU 实例运行 `bash deploy_compshare.sh` 并启动 `8790` 端口，通过 `verify_protocol.py --require-gpu` 5/5 协议自检；
2. 复用上面的 SSH 隧道映射 `8790` 端口；
3. 本机执行 `pnpm dev:5090`，打开 `http://127.0.0.1:5173`，右上角显示 `✓ GPU 就绪` 即可拨通真实数字人视频电话。

### 3. 切换与行为说明

- `BRAIN_BACKEND=locavatar` 时网关不依赖任何云端 Key；`BRAIN_BACKEND_1V1` / `BRAIN_BACKEND_LIVE` 可分别指定两种模式的后端（`gateway.hello.backends` 下发能力矩阵，前端按模式自动查表）；
- 前端按 `gateway.hello` 自动做能力开关：隐藏当前内核不支持的屏幕共享/摄像头、多语种、Voice Design、Standby，显示 `localAvatar · Vidu S3` 标签与状态；按 Vidu S3 许可要求，画面右下角保留 `Vidu S3 · AI 合成` 水印，直播叠加「AI 合成内容」角标；
- 会话所有权：单个 GPU 会话由首个 `session.start` 的 WS 持有租约（`ownerId`），非 owner 的 `session.start` / `locavatar.say` / `locavatar.cancel` 返回 403；`POST /api/locavatar/close` 默认只释放调用方订阅，`{force:true}` 才强制关闭会话；`MOMO_API_TOKEN` 为空时保持旧行为但启动告警；
- 直播弹幕/礼物/SC/冷场暖场复用现有优先级队列（待播上限 16、每批 4、say 限速 2.5s/队列上限 6），默认经 `LOCAVATAR_LLM_*` 合成 1–2 句口播再走 `LocAvatarHub.say(text, interrupt)`（失败/超时回退模板）；`/api/live/instruct` 在 localAvatar 下不再朗读原文；直播模式浏览器不开麦（避免与 bridge 连续拾音抢 `turn_lock`）；
- RTMP 由 GPU 侧 FFmpeg 直推（补丁 0005 异步有界队列 + 自动重启），入口为 `POST /api/locavatar/rtmp`，host 需在 `LIVE_RTMP_ALLOW_HOSTS` 或 `LIVE_RTMP_*` 白名单内，网关日志脱敏。

### 4. 可选 LiveKit SFU（低延迟 + 免 NAT 穿透）

- 网关 `createLiveKitToken` 签发短期 JWT（room 强制为 `LIVEKIT_ROOM`，metadata 带 `wsId`）：1V1 且是活跃会话 owner 的 WS 获 `role=publisher`（开麦走浏览器 AEC），live 模式、`/stage`、`/admin` 仅 `role=subscriber`；配置 `TRANSPORT=livekit` 与 `LIVEKIT_URL` / `LIVEKIT_API_KEY` / `LIVEKIT_API_SECRET` / `LIVEKIT_ROOM`；
- 前端采用双栈平滑切换：收到 `livekit.token` 后**不立即销毁 MSE 播放器**，等 LiveKit 视频轨 attach 成功才停 MSE 并发送 `locavatar.media.mode=livekit`（网关暂停向该 WS 扇出 `0x40`）；失败则 `leave()` 并继续 MSE 播放；
- 网关仍是 bridge 唯一 WS owner，`server/locavatar-server/avatar_publisher/` 标记为实验性，不可与网关同时占用 bridge；
- 故障或不想引入媒体服务时，改回 `TRANSPORT=ws` 即自动降级 WS fMP4 + MSE。

### 5. 测试、构建与可观测性

```bash
pnpm typecheck   # 全量类型检查
pnpm build       # gateway/protocol/mock-avatar tsc + web vite build
pnpm test        # node --test（gateway: 弹幕队列/Hub 状态机/LiveKit JWT/鉴权/重采样；web: 播放策略）
```

- CI：`.github/workflows/ci.yml` 在 Node 22 + pnpm 11 上执行 `typecheck → build → test`；
- `/api/metrics`（JSON，可选 `?format=prometheus`）暴露 localAvatar phase/subscribers/queueDepth/丢帧/重连/RTMP 统计与 `llm_ttft_ms` 等指标；另含 GPU 会话指标（`session_open/session_duration_ms/session_last_ms/session_closes/session_seconds_accum/session_cost_cny_current/session_cost_cny_accum/session_hourly_cost_cny`）、`bridge_conflicts`（409 计数）与可选 `gpu_memory_used_mb/gpu_memory_total_mb/gpu_fps`；前端每 5s 上报 `diagnostics.locavatar`，`/admin` 展示 localAvatar 状态区（含会话时长/估算成本/显存/GPU FPS）；
- 成本护栏（`LOCAVATAR_GPU_HOURLY_COST_CNY=0` 时不估算费用）：最后订阅者退出后按 `LOCAVATAR_SUBSCRIBER_GRACE_MS` 宽限关闭 GPU 会话；Hub 每 5s 心跳检查会话时长，超过 `LOCAVATAR_GPU_COST_WARN_MINUTES` 发 warn 日志，会话结束输出时长并计入 `session_closed` 事件与指标；
- **P2 仍待 GPU 主机验证**：补丁 0006 准全双工内核（流式 LLM/TTS 分句）、LiveKit TurnDetector sidecar、无头直播 keepalive、WebCodecs 低延迟播放、多会话/多 GPU 调度、bridge 侧 GPU 显存/fps 指标输出。

---

## 弹幕 Webhook 与 RTMP 直播推流

### 1. 接入外部平台弹幕（兼容抖音/B站抓取脚本）

网关内置 `POST http://127.0.0.1:8787/api/danmaku`，任意弹幕抓取工具（如参考开源项目 [`cyber-xiaoya-live`](https://github.com/cyber-xiaoya/cyber-xiaoya-live) 的弹幕采集脚本）均可直接推送：

```bash
# 普通观众弹幕（160ms 低延迟合并防抖）
curl -X POST http://127.0.0.1:8787/api/danmaku \
  -H "Content-Type: application/json" \
  -d '{"user":"清风徐来","content":"主播能用日语夸我一句吗？","danmakuType":"chat"}'

# 礼物连击（自动合并同观众同礼物连击数并触发高优先级动作）
curl -X POST http://127.0.0.1:8787/api/danmaku \
  -H "Content-Type: application/json" \
  -d '{"user":"榜一大哥","gift":"浪漫比心","count":3,"danmakuType":"gift"}'

# 醒目留言 SuperChat（立即优先回复）
curl -X POST http://127.0.0.1:8787/api/danmaku \
  -H "Content-Type: application/json" \
  -d '{"user":"品牌体验官","content":"介绍一下你的核心语音能力吧","danmakuType":"superchat"}'
```

### 2. 推流到国内外直播平台（直播伴侣 / `/stage` + `/admin` / `dycast` / RTMP）

Momo 直播间已完整打通真实抖音开播闭环，详见保姆级操作手册 [docs/DOUYIN_LIVE_CODEX_GUIDE.md](./docs/DOUYIN_LIVE_CODEX_GUIDE.md)：
- **双屏独立导播路由**：`http://127.0.0.1:5173/stage`（或一键「🪟 弹 9:16 伴侣窗」，严格 9:16 竖屏/铺满窗口零黑边、自带「AI 合成内容」合规角标与防白屏/6.5s 卡帧自动恢复）专供抖音直播伴侣/OBS 采集；`http://127.0.0.1:5173/admin` 独立导播台不断流发口播、下导演指令、控动作与看弹幕；
- **macOS 零杂音抓声**：网页内置 `setSinkId` 一键定向输出至 `BlackHole 2ch` 喂给抖音直播伴侣（不改系统声卡、防提示音串入）；
- **真实观众弹幕回流**：网关原生提供 **`ws://127.0.0.1:8787/ws/dycast`** 直连开源 `dycast`（内置防重过滤与杂音屏蔽），并附带 `scripts/douyin-danmaku-bridge.mjs` 控制台转发器 v2；
- **原生 RTMP / RTMPS 直推**：有抖音推流码时支持双栏粘贴服务器 + 串流密钥、推流连通探测，并可选「全屏沉浸模式」OBS 采集。

---

## 开源 Agent Skill

仓库内置标准化的 [Momo Agent Skill](./skills/momo/SKILL.md)，支持在 **Antigravity / Claude Code / Codex / Cursor** 等 AI 编程工具中一键安装，让 Agent 帮你完成环境配置、4090/5090 部署、弹幕 Webhook 对接与人设定制：

```bash
npx skills add qmcloud/momo --skill momo
```

---

## 仓库结构

```text
Momo/
├── apps/
│   ├── web/                     # React 19 + Vite 工作台（1V1 视频通话 UI + 抖音风直播间 UI + localAvatar MSE/LiveKit 播放器，含 node --test 播放策略单测）
│   ├── gateway/                 # Node/TS 网关（实时协议桥接、双水位流控、LocAvatarHub/LiveKit JWT、弹幕调度，含 test/ 单测）
│   └── mock-avatar/             # 零 GPU 本地占位渲染服务（实现完整 momo-avatar-v1 协议）
├── packages/
│   └── protocol/                # 共享 TypeScript 协议与二进制分片编解码
├── server/
│   ├── flashhead-server/        # SoulX-FlashHead FastAPI 推理服务、协议自检与部署脚本
│   └── locavatar-server/        # localAvatar 桥接补丁（say/persona/session-auth/rtmp/runtime-hardening）、provision/run/verify 脚本与 avatar_publisher
├── skills/
│   └── momo/SKILL.md            # 开源 Agent Skill
├── assets/                      # 内置人像与待机参考素材
├── docs/
│   ├── DOUYIN_LIVE_CODEX_GUIDE.md # 真实抖音直播伴侣 + dycast + RTMP 联调指南
│   ├── COMPSHARE_CODEX_GUIDE.md # RTX 4090/5090 算力主机部署指南
│   └── LOCAVATAR_GPU_GUIDE.md   # localAvatar 数字人内核（Vidu S3 / H3 / LiveKit）GPU 接入指南
├── scripts/
│   └── douyin-danmaku-bridge.mjs # 抖音弹幕桥接与 v2 控制台转发脚本
├── .github/
│   └── workflows/ci.yml         # CI：typecheck + build + test
├── .env.example                 # 完整可配置环境变量模板
└── LICENSE                      # MIT License
```

---

## 交流群

<div align="center">

<img src="./docs/assets/wechat-group.png" width="220" alt="扫码进交流群" />

**扫码进交流群**

</div>

---

## 致谢与许可

- 1V1 实时人像渲染基于开源模型 [SoulX-FlashHead](https://github.com/Soul-AILab/SoulX-FlashHead)；
- 数字人内核 [localAvatar](https://github.com/locraftapp/locavatar)（Vidu S3 / SenseNova-Realita H3 引擎），使用需遵守 Vidu S3 Community License（仅 Applicable Territory 可商用，界面保留 `Vidu S3` 署名与 AI 合成标识）及 MiniMax H3 Community License；
- 直播间弹幕与互动架构灵感参考开源社区项目 [cyber-xiaoya-live](https://github.com/cyber-xiaoya/cyber-xiaoya-live)。

本项目基于 [MIT License](./LICENSE) 开源。请合理合规使用数字人直播能力，遵守各平台直播规范与 AI 内容标识要求。
