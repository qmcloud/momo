# LocAvatar GPU 接入指南（Momo 数字人内核）

本文档说明如何把 **LocAvatar**（`locraftapp/locavatar`，`apps/web/server/vidu_live.py`，端口 `8894`）
作为数字人内核接入 Momo：租用/自购一台 Linux + NVIDIA GPU 主机跑「打过补丁的 LocAvatar bridge +
Momo 网关」，浏览器继续使用 Momo Studio 的 1V1 电话 UI、`/stage` 纯净播控与 `/admin` 导播台，
默认以 **WS fMP4 + MSE** 传输画面，可选 **LiveKit SFU** 实时音视频。MOSS-Live 1.1 链路完整保留，
通过 `BRAIN_BACKEND=moss` 一键回退。

> 相关文件：[`server/locavatar-server/`](../server/locavatar-server/README.md)、
> [`.env.example`](../.env.example)、[`apps/gateway/src/locAvatarClient.ts`](../apps/gateway/src/locAvatarClient.ts)、
> [`apps/gateway/src/livekitToken.ts`](../apps/gateway/src/livekitToken.ts)、
> [`apps/web/src/locavatar/`](../apps/web/src/locavatar/)。

---

## 1. 定位与总体架构

LocAvatar 提供端到端数字人内核：Silero VAD → SenseVoice ASR → LLM（OpenAI 兼容 endpoint/model/key）
→ MOSS-TTS-Nano（支持零样本音色克隆）→ Vidu S3 或 SenseNova-Realita H3 原生 C++/CUDA 引擎 →
WebRTC/WS 输出 H.264 2.1Mbps + AAC 96kbps fMP4。Momo 提供外壳：1V1 视频陪伴 UI、抖音风直播间、
弹幕/礼物/SC 优先级队列、冷场暖场、`/stage` + `/admin`、dycast 接入、RTMP 推流、GPU 部署脚本与 Agent Skill。

```text
本地 Windows（开发机/主播机）                       租用 Linux GPU 主机（RTX 5090，就近地域）
┌─────────────────────────┐    SSH 隧道/Tailscale  ┌──────────────────────────────────────────────┐
│ 浏览器：Studio          │◄──────────────────────►│ Momo Gateway :8787（绑 127.0.0.1）          │
│  - 1V1 电话 UI          │        -L 8787         │  ├─ LocAvatarHub 单例：唯一 GPU 会话拥有者      │
│  - /stage 9:16 播控     │                        │  ├─ 弹幕/礼物/SC 调度 + 冷场暖场               │
│  - /admin 导播台        │                        │  ├─ 媒体扇出（fMP4 → 0x40 tag）                │
│  - MSE fMP4 播放器      │                        │  ├─ RTMP 控制 / 会话释放 / 健康状态             │
│                         │                        │  └─ 控制/事件适配 ── HTTP + WS ──┐              │
└─────────────────────────┘                        │                                  ▼              │
  ▲                                                 │ LocAvatar Bridge :8894（仅 127.0.0.1）         │
  │ POST /api/danmaku、ws://…/ws/dycast             │  └─ vidu_generate --live-worker（或 h3_stream）│
  └── 本机弹幕抓取脚本经隧道投递                     │ 可选：FFmpeg 服务端 -c copy 直推 RTMP           │
                                                    │ 可选：LiveKit SFU + avatar_publisher           │
                                                    └──────────────────────────────────────────────┘
```

三条主数据流：
1. **1V1 对话**：浏览器 16kHz PCM（20ms/640B）→ Gateway → `LocAvatarHub`（重分帧）→ bridge `/api/avatar-live/stream` → VAD/ASR/LLM/TTS/worker → fMP4 → Gateway 贴 `BIN_TAG.LOCAVATAR_MEDIA(0x40)` → 浏览器 MSE 播放（`TRANSPORT=livekit` 时改用 LiveKit 订阅）。
2. **直播口播/弹幕**：`/api/danmaku`、`/ws/dycast`、`/admin` 按钮 → Gateway 优先级队列 → `say(text)` → bridge TTS+worker → 同一路 fMP4 扇出给 `/stage`、`/admin`，并可由 GPU 侧 FFmpeg 直推 RTMP。
3. **配置面**：人设 `PersonaConfig` → bridge 首条 WS 文本帧的 `system_prompt`/`history_limit`（补丁 0002）；人像/音色/引擎继续走 bridge 原有 HTTP API。

---

## 2. 硬件与系统要求（Stage 0 实测确认）

| 维度 | 要求 |
| --- | --- |
| GPU | 目标卡 **RTX 5090 32GB**（完整卡、非 vGPU 切片、不被其他进程占显存）；RTX 4090 24GB 仅作 1V1 预算档（无 nvfp4 权重、无 Vidu 480×2 常驻） |
| 驱动/CUDA | 驱动支持 CUDA 12.8（R570+），CUDA 12.8 + cuDNN 9 |
| 系统 | Ubuntu 22.04 / 24.04；Windows/macOS 官方 Coming Soon（本机 Windows 只能做前端/网关开发） |
| Python | 3.10 + `torch==2.8.0`（cu128）+ `torchvision==0.23.0`（版本由 `server/locavatar-server/versions.lock` 锁定，`provision.sh` 读取） |
| 构建 | CMake ≥ 3.25、Ninja、C++20、`CMAKE_CUDA_ARCHITECTURES=120`（5090）/ `89`（4090） |
| 媒体/前端 | FFmpeg/FFprobe、Node ≥ 22（仅 Web Demo 构建需要） |
| 存储 | ≥ 250GB NVMe 数据盘单独挂载（Vidu 包 41.58GB + H3 数十 GB + WearAct 5.8GB + Loxi 2.83GB + 构建产物 + weight-cache） |
| 内存 | ≥ 32GB（自购建议 64GB） |
| 网络 | 国内云主机直连 Hugging Face 不稳：`HF_ENDPOINT=https://hf-mirror.com` 或预下载后上传；选离用户最近地域，验收 RTT p95 ≤ 50ms、抖动 ≤ 20ms、丢包 ≤ 0.5% |

单卡资源账（官方/前期数据，待 Stage 0 复测）：Vidu S3 480×2 双常驻峰值约 30.4GiB、H3 约 24.3GiB、
WearAct 约 10.7GiB、Loxi 约 12.2GiB——**同一时刻只能 1 个活动会话/1 种模式**（bridge `connect()` 409），
weight-cache 放 NVMe 可把 Vidu 重载压到约 4.7s。

---

## 3. 能力边界（决定前端能力开关）

| 维度 | LocAvatar 现状 | 对 Momo 的影响 |
| --- | --- | --- |
| 交互 | 准全双工（连续拾音 + 前端稳定 partial 才可打断）：VAD 0.4s 断句 → ASR → LLM → TTS → 视频串行管线；播放窗口边界打断 + 5 帧 crossfade；预渲染垫话约 0.69s；无流式 LLM/TTS 分句与附和 | 1V1 可用，但无 MOSS 的语义全双工/附和/断点续说（补丁 0006 规划在 P2） |
| 语言/人设 | bridge `LANGUAGES` 仅 `zh`/`en`；`DIALOGUE_PROMPTS` 硬编码 | 补丁 0002 支持 `system_prompt`/`history_limit`；多语种需另补 |
| 人像/音色 | 人像绑定 worker 生命周期，换图/换引擎重启 worker；MOSS-TTS 支持零样本克隆 | 适合固定主播；换人像需预热提示 |
| 会话 | 单 GPU 单会话、默认无鉴权（仅 origin 校验） | 网关单例 Hub 扇出；只绑 127.0.0.1；补丁 0003/0005 加 Bearer token（仅 header，比较常量时间）与 `/session/close`，`say` 队列上限 16 |
| 传输 | 自带 WebRTC（`iceServers=[]` 仅 host candidate，跨 NAT 不可用）；WS fMP4 `/api/avatar-live/stream` | 不走自带 WebRTC；默认网关转发 WS fMP4（MSE）；推荐可选 LiveKit SFU |
| 屏幕/摄像头视觉、14 语种、Voice Design、Standby、MOSS 调参 | **不支持** | 前端在 `brainBackend=locavatar` 下隐藏这些控件并显示 LocAvatar 状态 |
| 许可证 | Vidu S3 Community License（排除 EU/UK/US/KR，Applicable Territory 可商用，商用 UI 需标 "Vidu S3"，年关联收入 > $1M 需书面授权，不得移除 AI 标识）；H3 走 MiniMax H3 Community License | 上线前过法务；UI 已保留署名与 AI 标识 |

本仓库在 LocAvatar 模式下的前端行为：
- 隐藏：共享屏幕/摄像头按钮、"纯语音/实时数字人" 切换、Voice Design、Standby/不抢话/`persona.model` 标签、MOSS 调参入口；
- 显示：`LocAvatar · Vidu S3` 标签、右上角 LocAvatar 状态（引擎/队列/传输方式）、画面右下角 `Vidu S3 · AI 合成` 水印，直播模式继续叠加 `AI 合成内容 · 虚拟数字人直播` 角标；
- 1V1 通话 CTA 在 `hasLocAvatar` 为真时可用，文案为「拨通数字人电话」/「拨通 LocAvatar 数字人电话」；直播启动按钮为「启动 LocAvatar 直播（Vidu S3 · AI 合成）」。

---

## 4. Stage 0：内核跑通（Go / No-Go，需 GPU 主机）

1. 租 RTX 5090 32GB（Ubuntu 22.04、CUDA 12.8、≥150GB 数据盘、就近地域）。`UPSTREAM_COMMIT` 已固定到 `ef3e73f4a62cf5e3d6ee0d7aae12f1ae41338db0`（补丁基于该提交生成）；仅在升级上游时用 `git ls-remote https://github.com/locraftapp/locavatar.git HEAD` 重固定。
2. 在 GPU 主机执行 provisioning（克隆、打 5 个补丁 0001–0005、建 venv、构建 Vidu S3 + H3、下载模型、写 env；版本读 `versions.lock`，已完成阶段在 `${WORK_DIR}/.provision` 留时间戳以幂等跳过，`--force` 重做）：
   ```bash
   bash server/locavatar-server/provision.sh \
     --work-dir /data/locavatar --models-dir /data/locavatar/models --arch 120
   ```
   也可改用 `server/locavatar-server/Dockerfile`（构建阶段 `--skip-host-check` 无需 GPU，模型挂载 `/data/locavatar/models` 卷，`HEALTHCHECK` 用 Bearer token 访问 `/api/avatar-live/status`），详见 `server/locavatar-server/README.md`；镜像构建与运行需在目标 GPU 主机验证。
3. 启动 bridge（必须只绑 `127.0.0.1:8894`）：
   ```bash
   export LOCAVATAR_ENV_FILE=/data/locavatar/locavatar.env
   bash server/locavatar-server/run_bridge.sh
   ```
4. 在 GPU 主机（或经隧道）跑验收探针：
   ```bash
   python3 server/locavatar-server/verify_locavatar.py \
     --url http://127.0.0.1:8894 --token "$LOCAVATAR_BRIDGE_TOKEN" --assert-auth \
     --seconds 10 --min-fps 24 --max-say-ms 3.5 --http-say
   # 上线门禁（需真实 RTMP 推流地址）：开启 RTMP 并 2h 压测，监控事件循环尾延迟/重启恢复/丢帧
   python3 server/locavatar-server/verify_locavatar.py \
     --url http://127.0.0.1:8894 --assert-auth --rtmp-url "$RTMP_URL" --rtmp --soak 2h
   ```
   探针覆盖：`status` 就绪与补丁字段（`session_active/queue_depth/current_turn/rtmp_active/rtmp_dropped/rtmp_restarts/say_dropped`）、token 401/200（仅 `Authorization: Bearer`，不走 query）、fMP4 init（`ftyp+moov`）与 `moof` 帧率/码率、并发第二路 WS 返回 409、`{"type":"say"}` 的 `say_start/reply_text/speaking/rendered` 事件与首窗延迟、关闭 WS 后 GPU 会话释放（或 `/session/close` 兜底）、RTMP 开关（需活跃会话）、`--soak` 长时压测与 RTMP 重启观测。
5. 经 `ssh -N -L 8894:127.0.0.1:8894` 在本机 Chrome 打开上游 Web Demo 验证 MSE 播放与音画同步；实测 TTFF、稳态 fps、显存、冷/热启动、换人像耗时、2h 稳定性。
6. 按需验证 LiveKit：起单节点 `avatar_publisher/livekit.yaml` → 启动 `avatar_publisher/publisher.py` → 网关 `TRANSPORT=livekit` 签发 JWT → 浏览器订阅/开麦，记录端到端延迟、音画同步与 publisher CPU（见 `server/locavatar-server/avatar_publisher/README.md`）。
7. 实测表（写入 PR/Issue）：

   | 项目 | 目标门禁 | 实测 |
   | --- | --- | --- |
   | 分辨率/帧率 | ≥ 768×1024 等效 ≥ 24fps | |
   | TTFF（未知回复，Vidu/H3） | Vidu p95 ≤ 3.5s；H3 ≤ 1.5s（含 LLM 首句） | |
   | `say()` 首窗 | ≤ 1.5s | |
   | 同区 RTT | p95 ≤ 50ms / 抖动 ≤ 20ms / 丢包 ≤ 0.5% | |
   | 1V1 播放缓冲（MSE/WebCodecs） | ≤ 0.3s（目标）/ MSE ≤ 0.5s | |
   | 感知开口（垫话） | ≤ 0.7s | |
   | 稳定性 | 2h 无崩溃、断线重连、会话归零（无 409 锁死） | |
   | 隧道/Tailscale 播放 | 不卡顿、不花屏 | |

   门禁不达标：切 H3 或降分辨率后复测；仍不达标则停止投入，维持 MOSS + FlashHead（`BRAIN_BACKEND=moss`）。

---

## 5. 网关与前端配置

### 5.1 网关 `.env`（新增，全部默认向后兼容）

```env
# 大脑后端：moss（默认，原链路）| locavatar（LocAvatar 内核）
BRAIN_BACKEND=locavatar
# 可选：按模式分别指定后端（推荐 1V1 留 MOSS、直播用 LocAvatar），覆盖 BRAIN_BACKEND
BRAIN_BACKEND_1V1=
BRAIN_BACKEND_LIVE=
# 媒体传输：ws（默认，网关转发 fMP4 → 浏览器 MSE）| livekit（网关签发 JWT，媒体走 LiveKit SFU）
TRANSPORT=ws

# LocAvatar bridge（GPU 主机 127.0.0.1，经 SSH 隧道/Tailscale 访问）
LOCAVATAR_BRIDGE_URL=http://127.0.0.1:8894
# bridge 环境变量 LOCAVATAR_BRIDGE_TOKEN（补丁 0003/0005 读取，不再用命令行 --token）
# 网关与 verify 均用 Authorization: Bearer header；query token 已被拒绝以免进访问日志
LOCAVATAR_BRIDGE_TOKEN=
LOCAVATAR_LANGUAGE=zh          # bridge LANGUAGES 仅支持 zh / en
LOCAVATAR_ENGINE=vidu          # 默认引擎（vidu | h3），bridge 侧热切换
LOCAVATAR_SIZE=384x2           # 4090: 288x2/384x2；5090: 384x2/480x2
# 人设 system_prompt 由 PersonaConfig 拼接下发；以下为默认 LLM（也可在 bridge .env 中配置）
LOCAVATAR_LLM_ENDPOINT=
LOCAVATAR_LLM_MODEL=
LOCAVATAR_LLM_API_KEY=
LOCAVATAR_MIC_RATE=16000       # 上行 PCM 采样率（16k 以外的值由网关线性重采样为 16k/20ms 帧）
LOCAVATAR_SUBSCRIBER_GRACE_MS=8000  # 最后订阅者退出后的会话保留窗口（期间重连不触发 409）
LOCAVATAR_LIVE_USE_LLM=true    # 弹幕/礼物/SC 口播经人设 LLM 合成（1.5s 超时回退模板）
LOCAVATAR_GPU_HOURLY_COST_CNY=0     # GPU 小时单价（CNY，0=不估算费用；5090 按量参考 3.2）
LOCAVATAR_GPU_COST_WARN_MINUTES=60  # 会话持续超过 N 分钟时发 warn 日志（Hub 心跳检查）

# LiveKit（仅 TRANSPORT=livekit 时需要）
LIVEKIT_URL=ws://127.0.0.1:7880
LIVEKIT_API_KEY=
LIVEKIT_API_SECRET=
LIVEKIT_ROOM=momo

# 网关鉴权与白名单（非 loopback 部署建议必填）
MOMO_API_TOKEN=             # 空：保持旧行为并启动告警；填写后 /api/* 与 WS 升级需 Bearer / ?token=
MOMO_ALLOWED_ORIGINS=       # 逗号分隔 CORS/WS Origin；默认本地 5173/8787
LIVE_RTMP_ALLOW_HOSTS=         # POST /api/locavatar/rtmp 的 host 白名单；空则仅允许 LIVE_RTMP_* 已配置的 host
```

注意：`BRAIN_BACKEND=locavatar` 时网关**不再要求 `MOSS_API_KEY`**；`VIDU_API_KEY` 也不会被使用。
`BRAIN_BACKEND=moss`（默认）时所有原有逻辑、状态机与校验保持不变。

### 5.2 协议与网关行为

- `packages/protocol`：新增 `BIN_TAG.LOCAVATAR_MEDIA = 0x40`（`[tag][4B metaLen LE][metaJSON][payload]`，meta 含 `seq/ts/isInit/mime/stage/turn/epoch`）、`BrainBackend`、`BackendMatrix`、`TransportMode`、`LocAvatarSessionStatus`（含 `epoch/ownerId/queueDepth/reconnects/sayDropped/rtmpDropped/rtmpRestarts`）、`LocAvatarStartConfig`、`LiveKitTokenGrant`；客户端新增 `session.start.locavatar`、`locavatar.say`、`locavatar.cancel`、`locavatar.media.mode`、`diagnostics.locavatar`、`livekit.token.request`；服务端新增 `gateway.hello.{brainBackend,backends,hasLocAvatar,transport,hasLiveKit,locAvatar}`、`locavatar.status`、`locavatar.event`、`livekit.token`。
- `LocAvatarHub`（`apps/gateway/src/locAvatarClient.ts`）：单例持有 bridge WS 会话（owner 租约 + 单飞启动 + epoch/断线看门狗 1s/2s/5s、最多 5 次）；缓存 init segment（`ftyp+moov`，含首个 `moof` 前）并回放给后加入的订阅者；把 16kHz PCM 重分帧为 640B/20ms（必要时重采样）；扇出 fMP4 到所有订阅者（`bufferedAmount > 512KB` 丢帧保护，5s 内连续超限 `ws.close(1013)`）；`say(text, interrupt)` 走 WS 文本帧；`cancel()` 发 `{"type":"say","interrupt":true}` 并在需要时调用 `/session/close`；最后订阅者退出后按 `LOCAVATAR_SUBSCRIBER_GRACE_MS` 宽限关闭 GPU 会话；`shutdown()` 触发 `closed` 事件供网关广播 idle 并清理所有 WS 订阅；bridge 返回 409 时发出 `conflict` 事件（网关计入 `bridge_conflicts` 并告警）；记录会话开始时间，关闭/重启/退出时发出 `session_closed`（含 `reason/durationMs/costCny`），`getSessionStats()` 供 `/api/metrics` 与状态使用；心跳每 5s 检查会话时长，超过 `LOCAVATAR_GPU_COST_WARN_MINUTES` 发 warn 日志；`refreshBridgeStatus()` 透传可选 GPU 字段（`gpu_memory_used_mb/gpu_memory_total_mb/gpu_fps`，无则缺省）。
- 事件映射：bridge `stage` 事件 → `locavatar.event`；`reply_text` → `transcript.output`；`endpoint` → `transcript.input`；状态变化 → `locavatar.status`（同时借 `moss.status` 驱动前端既有连接态）。
- 鉴权（`apps/gateway/src/http/auth.ts`）：`MOMO_API_TOKEN` 为空保持旧行为并告警；设置后除 `/api/health`、`/`、`/assets/*` 外全部 `/api/*` 要求 `Authorization: Bearer` / `X-Momo-Token`，WS 升级同时校验 `MOMO_ALLOWED_ORIGINS` 与 Bearer/`?token=`（常量时间比较）。
- HTTP：
  - `GET  /api/locavatar/status`（含 bridge + hub 状态、队列深度、owner、epoch、是否 LiveKit 可用）
  - `POST /api/locavatar/say {text, interrupt}`、`POST /api/locavatar/cancel`（owner 限定）
  - `POST /api/locavatar/rtmp {on, url}`（host 白名单，转发到 bridge 补丁 0004/0005：异步有界队列 tee，URL 日志脱敏；无活跃会话时 bridge 返回 409）
  - `POST /api/locavatar/close`（默认释放调用方订阅；`{force:true}` 强制释放 GPU 会话，并广播 idle 清理全部订阅）
  - `GET  /api/metrics`（JSON 或 `?format=prometheus`，含 phase/subscribers/queueDepth/丢帧/重连/RTMP/say/llm 耗时；P2 新增 GPU 会话指标 `session_open/session_duration_ms/session_last_ms/session_closes/session_seconds_accum/session_cost_cny_current/session_cost_cny_accum/session_hourly_cost_cny`、`bridge_conflicts`（409 计数）与可选 `gpu_memory_used_mb/gpu_memory_total_mb/gpu_fps`）；`locavatar.status` 新增可选 `sessionDurationMs/sessionCostCny/sessionCostCnyTotal/gpuMemoryUsedMb/gpuMemoryTotalMb/gpuFps`（Admin 状态区展示）
  - `/api/live/status` 扩展 `brainBackend/backends/transport/locAvatar`；`/api/live/speak|instruct|cancel` 在 LocAvatar 下转成 `say()/cancel()`（`instruct` 经 LLM 合成导演指令，不再朗读原文）。
- 前端（`apps/web/src/locavatar/` 与 `apps/web/src/hooks/useGatewaySocket.ts`，已从 `App.tsx` 拆出）：
  - `playoutPolicy.ts`：纯函数播放策略（`decideSeekTarget`/`shouldResetOnOverflow`/`exceededResetBudget`/`getPlayoutConfig`）；
  - `locAvatarPlayer.ts`：低延迟 MSE fMP4 播放器（`video/mp4; codecs="avc1.42E01F, mp4a.40.2"` 候选回退），目标延迟 1V1 1.0s / 直播 2.0s，仅当 `latency > target + 0.5` 且距上次 seek ≥ 2s 才 seek（目标 `bufferedEnd - target`）；溢出/错误/stalled 触发 `resetPipeline()` 且连续重置超过 3 次停止重试；自动播放被拦时降级 muted 并提示点击解锁；`getStats()` 含 `seekCount/resetCount/autoplayBlocked`；
  - `livekitSession.ts`：动态 `import("livekit-client")`，订阅视频/音频轨，处理 `TrackSubscribedFailed`/`Disconnected` 重连一次，`leave()` 清理音频元素与监听；
  - `useLocAvatarSession.ts`：创建/停栈/双栈切换/ducking/beforeunload 清理与 5s `diagnostics.locavatar` 上报；`useGatewaySocket.ts`：LocAvatar/LiveKit 控制消息分支；
  - `gateway.hello.backends` 按 `appMode` 查表决定是否启用 LocAvatar 能力开关；直播模式不开麦，1V1 保留麦克风与 ducking。
  - LiveKit 双栈切换：收到 `livekit.token` 后先建新会话并等视频轨 attach 成功，再停旧 MSE 播放器并向网关发 `locavatar.media.mode=livekit`（该 WS 暂停收 `0x40`）；失败则 `leave()` 并保留原 MSE 播放。

---

## 6. 直播间 / 弹幕 / RTMP（LocAvatar 模式）

- 弹幕归一化、礼物连击合并、优先级与冷场暖场逻辑复用原有实现（`apps/gateway/src/live/danmaku.ts`：待播队列上限 16、每批 4、按 interrupt > superchat > gift > chat > enter 排序，溢出保留高优先级），出口从 `moss.createResponse` 换成 `hub.say()`；SC/礼物连击/导播「打断」会 `interrupt=true` 立即取消当前生成并插队（`say_queue.clear()` + `abandon(current_turn)` + `playback.interrupt()`）。
- `LOCAVATAR_LIVE_USE_LLM`（默认 `true`）：`liveLlmComposer.ts` 把昵称/礼物/SC/弹幕列表交给 `LOCAVATAR_LLM_*` 合成 1–2 句口播（1.5s 超时回退模板），再进 `LocAvatarSayQueue`（限速 2.5s、上限 6、溢出丢最低优先级）；`/api/live/instruct` 同样走 LLM 合成，不再朗读原文；直播模式浏览器不开麦。
- `say()` 回合跳过 VAD/ASR/LLM，直接 `render_speech` → worker → `Playback.append`，复用现有 crossfade/打断；事件含 `say_start`（带 `turn/text/queue_depth/say_dropped`）、`reply_text`、`generating/generated/rendered/speaking`、`idle`。补丁 0005 把 `say_queue` 限制为 16 条（溢出丢最旧并计数 `say_dropped`），等待播放改为可被 `interrupt` 立即切短。
- RTMP 直推：GPU 侧 `POST /api/avatar-live/rtmp {on, url}` 让补丁 0004/0005 的 `RtmpTee` 用 `ffmpeg -f mp4 -i pipe:0 -c copy -f flv <url>` 把 fMP4 原样推进平台；补丁 0005 将写入改为 `asyncio.Queue(256)` + 独立 writer task（`media()` 不阻塞事件循环），队列满丢最旧计数 `rtmp_dropped`，ffmpeg 退出/管道断后按 1s/3s/10s 最多重启 3 次并计数 `rtmp_restarts`，恢复时重发 init segment；RTMP 状态随 Service 生命周期（媒体 WS 断开不断流），但开启前必须存在活跃会话（否则 409）。竖屏用 `--size 384x2/480x2`（768×1280 / 960×1280 ≈ 9:16）。网关 `POST /api/locavatar/rtmp` 是对外入口，`LIVE_RTMP_*` 仍只存网关 `.env`，日志脱敏。
- 前端直播模式下隐藏微度/纯语音切换与微度计费面板，改为 LocAvatar 状态卡；`/stage` 与 `/admin` 仍订阅同一网关，画面保留 `Vidu S3 · AI 合成` 水印与 `AI 合成内容 · 虚拟数字人直播` 角标。

---

## 7. LiveKit（SFU）方案

- 网关 `createLiveKitToken`（`livekitToken.ts`，手写 HS256，TTL 30–86400s）签发 JWT：room 强制为 `LIVEKIT_ROOM`，metadata 带 `{wsId}`；仅 1V1 且为活跃 `locAvatarSubId` owner 的 WS 获 `role=publisher`（`canPublish=true` 开麦），live 模式、`/stage`、`/admin` 仅 `role=subscriber`；`session.start` 成功后自动下发 `livekit.token`，前端双栈切换（新轨 attach 成功后再停 MSE 并发送 `locavatar.media.mode=livekit`，失败回退 MSE）。
- LiveKit 单节点（`avatar_publisher/livekit.yaml`）无常驻 Redis；端口 7880/7881/UDP 范围/TURN，公网需 TLS + 域名备案，内网可在 Tailscale 内使用。
- 归属裁决（本阶段）：网关仍是 bridge 唯一 WS owner，`avatar_publisher` 标记为实验性且不得与网关同时占用 bridge（409）；若后续要 publisher 独占桥接，走 P2 的无头/tee 方案。
- 缺失环节 `avatar_publisher`（隐藏参与者：订阅浏览器 mic → 16k PCM 写 bridge；发布 bridge H.264+AAC 为 LiveKit 轨）见 `server/locavatar-server/avatar_publisher/README.md`，含候选实现 `publisher.py`（ffmpeg 解码路径）与 tee 路径说明，需在 Stage 0 实测选型。
- 回退：`TRANSPORT=ws` 即可完全不用 LiveKit。

---

## 8. 延迟预算与优化方向（同区 5090 参考）

| 环节 | 现状/参考 | 优化目标 | 本仓库状态 |
| --- | --- | --- | --- |
| 上行 mic→GPU | 20ms 帧 + RTT 10–40ms + 抖动 ≈ 30–60ms | ≤ 80ms p95 | 网关按 640B/20ms 重分帧，可经 SSH/Tailscale |
| VAD 断句 | 0.4s（`ENDPOINT_SILENCE`） | 0.25–0.3s（实测误触发率后调整） | bridge 参数（补丁未改，按需调 upstream 配置） |
| ASR/LLM/TTS/首窗 | Vidu 2.3s；未知回复首窗 3.1–3.9s；H3 1.25s；预渲染垫话 0.69s | H3 ≤ 1.25s；LLM 首句流式化 | 未改流水线（Stage 0/后续子项目） |
| 下行传输+播放 | SSH/TCP 抖动；MSE 缓冲 0.5–2s | WebCodecs 缓冲 ≤ 0.3s；直播 MSE ≤ 2s | MSE 目标延迟 1V1 1.0s / 直播 2.0s，仅 `latency > target + 0.5` 且间隔 ≥ 2s 才 seek，溢出/错误自动 reset（连续 ≤ 3 次）；**WebCodecs 未实现**（fMP4 解封装需 mp4box，见 §12） |
| 感知开口 | 等真实首窗 2.3–3.9s | 本地缓存垫话 0–0.3s 开口后交叉淡入真实回复 | **未实现**（规划在 Stage 2/3，需要把预渲染垫话缓存到 OPFS/IndexedDB 并与音频时钟对齐） |
| 网络 | SSH 承载音视频会 TCP 队头阻塞 | 同区直连或 Tailscale/WireGuard(UDP) / LiveKit | 支持，运维在 `ssh -N -L` 只做控制面或改用 Tailscale |

LLM 建议选同区域/国内服务商（首 token p95 ≤ 500ms）或 LocAvatar 内置本地模型；验收记录
`mic_end → asr_done → llm_first_token → tts_first_chunk → first_video_window → browser_play` 的 p50/p95。

---

## 9. 安全、运维与成本护栏

- bridge 只绑 `127.0.0.1:8894`；`run_bridge.sh` 拒绝非 loopback 绑定；禁止公网放行 8894 / WebRTC 端口。
- 远程访问用 SSH 隧道（`ssh -N -L 8787:127.0.0.1:8787 -L 8894:127.0.0.1:8894`）或 Tailscale/WireGuard；生产面向公网时用带 TLS + 鉴权的反向代理。
- 开启 `LOCAVATAR_BRIDGE_TOKEN`（补丁 0003/0005：`run_bridge.sh` 仅导出环境变量由 bridge 读取，不出现在 argv/`ps`；只接受 `Authorization: Bearer` header 且用 `hmac.compare_digest` 比较，query token 被拒绝以免进访问日志；`/status` 路由同样校验 token），网关与 `verify_locavatar.py` 同步配置（均用 header）；LLM key 只放 GPU 主机 `.env`，不进日志/前端。
- systemd 模板：`server/locavatar-server/deploy/locavatar-bridge.service`（`EnvironmentFile=/data/locavatar/locavatar.env`、`Restart=on-failure`、`journald`、基础沙箱）。
- Docker：`server/locavatar-server/Dockerfile`（CUDA 12.8 devel→runtime 两阶段，构建时克隆/打补丁/编译引擎，模型在 `/data/locavatar/models` 卷，入口 `deploy/docker-entrypoint.sh` → `run_bridge.sh`，`HEALTHCHECK` 带 Bearer token 访问 `/api/avatar-live/status`）；运行用 `--gpus all --network host` 保持 bridge 仅绑 `127.0.0.1:8894`。**镜像构建与 Stage 0 验收必须在目标 GPU 主机验证。**
- 版本锁定与幂等：`versions.lock` 固定 torch/torchvision/cu128 index/模型包 id；`provision.sh` 在 `${WORK_DIR}/.provision` 写时间戳（venv/build/models），重跑自动跳过，`--force` 重做，`--skip-host-check` 供容器构建。
- 成本护栏：除宽限关会话外，网关记录每次会话时长/估算成本（`LOCAVATAR_GPU_HOURLY_COST_CNY`）、会话结束打日志（超 `LOCAVATAR_GPU_COST_WARN_MINUTES` 升级为 `console.warn` 告警）并输出 `session_*` 指标与 `/admin` 显示；建议配合云商定时停机脚本（5090 按量约 ¥3.2/h，24/7 ≈ ¥2300/月，以云商现价为准；1V1 按量、直播按需长租）。
- 自定义镜像：每张卡型一份（`locavatar-vidu-s3-sm120` / `sm89`）+ 持久化模型卷。
- 许可证：Vidu S3 仅 Applicable Territory 可商用，UI 保留 "Vidu S3" 署名与 AI 合成标识，年关联收入 > $1M 前联系授权；面向欧美韩请改用 H3 并复核 MiniMax H3 许可；不要删除第三方 NOTICE/许可证文件。

---

## 10. 故障排查

| 现象 | 原因/处理 |
| --- | --- |
| 第二次 `session.start` 报 409 / 卡死 | 上一个 GPU 会话未释放：等 `LOCAVATAR_SUBSCRIBER_GRACE_MS` 宽限，或 `POST /api/locavatar/close`（→ bridge `/api/avatar-live/session/close` 补丁 0003）；检查是否有页面占着订阅；确认 upstream 会话已 `close()` 后 `connect()` 会清理 stale session |
| bridge 返回 401 | `LOCAVATAR_BRIDGE_TOKEN` 与网关 `.env`、GPU 主机 `/data/locavatar/locavatar.env` 不一致；确认请求带 `Authorization: Bearer`（query `?token=` 已被补丁 0005 拒绝，且不出现在访问日志） |
| 页面一直"LocAvatar 接通中"或右上角异常 | 看网关日志的 `[locavatar]` 行与 `/api/locavatar/status.lastError`；确认 bridge `GET /api/avatar-live/status` `phase=ready` |
| 视频黑屏但声音正常 | init segment 未送达（先 `init` 后 `moof`）；检查 MSE codec 支持（Chrome 应支持 `avc1.42E01F, mp4a.40.2`）；确认 `viduVideoVisible` 已置位（首帧回调） |
| 1V1 无声音（浏览器策略） | 点击画面触发 `video.play()`；或确认 `handleConnect` 由用户手势触发 |
| RTMP 失败 | GPU 主机缺 `ffmpeg`；URL 必须 `rtmp://`/`rtmps://`；无活跃会话时开启 RTMP 返回 409；`POST /api/locavatar/rtmp` 与 `/status` 的 `rtmp_url` 已脱敏；看 `rtmp_active/rtmp_dropped/rtmp_restarts/rtmp_failed` 判断是否管道退出或已达 3 次重启上限（上限后需重新 `{on:true}`） |
| `verify_locavatar.py` 报 `status.ready` 失败 | bridge 仍在 warmup/模型下载/构建未完成；看 `run_bridge.sh` 日志与 `status.phase/error`；GPU 显存是否被占 |
| 补丁无法 apply | upstream 漂移：按 `server/locavatar-server/README.md` 的 `git apply --reject` 手动合入并重新导出 patch，同时更新 `UPSTREAM_COMMIT` |
| 人设生效但回答像模板 | 网关只在 `PersonaConfig` 非空时拼接 `system_prompt`（`你是{name}。{prompt}{instructions}`）；确认 bridge 首条 WS 帧包含 `system_prompt`，且 LLM 配置有效（否则走内置回复并 `llm_fallback`） |

---

## 11. 阶段验收清单

- **P0/P1 本地验收（无需 GPU，`pnpm typecheck && pnpm build && pnpm test` 绿）**：无 token 的 `/api/locavatar/*`、`/api/live/*`、WS 升级返回 401/403；live 模式下 `livekit.token.request` 只返回 subscriber；非 owner `session.start/say/cancel` 403；`close({force:true})` 后 1s 内广播 idle 且重新 `session.start` 不 409；`/api/live/instruct` 在 LocAvatar 下不朗读原文；live 模式不发 `MIC_AUDIO_PCM16`；LiveKit join 失败后 WS 播放器继续出帧；切 LiveKit 后该 WS 不再收 `0x40`；`/stage?autostart=1` 刷新自动重连；`BRAIN_BACKEND_1V1=moss` + `BRAIN_BACKEND_LIVE=locavatar` 同时可用；`/api/metrics` 字段齐全。
- **Stage 0（内核，需 GPU）**：见 §4 门禁表；`verify_locavatar.py` 全部 PASS（含 `--rtmp --soak 2h`）；LiveKit 方案选定发布路径。
- **Stage 1（1V1 MVP）**：连续 10 轮对话、中途打断、刷新重连、关闭页面后 bridge `session_active=false`、LiveKit 断线重连恢复、`BRAIN_BACKEND=moss` 原链路无回归、`pnpm typecheck && pnpm build && pnpm test` 通过。
- **Stage 2（直播间 MVP）**：2h 模拟直播（≥100 条弹幕、礼物连击、SC 打断、冷场暖场、断线恢复）；`/stage` 画面带 AI 标注与 "Vidu S3" 署名；RTMP 收到 768×1280 或 960×1280 H.264+AAC 且音画同步；停播后 GPU 会话释放。
- **Stage 3（产品化）**：自定义镜像 + 模型卷 + `provision.sh`/`run_bridge.sh`/`verify_locavatar.py` + `versions.lock`/时间戳幂等；提供 `Dockerfile` 与 `deploy/locavatar-bridge.service` systemd 模板（**构建/启动需 GPU 主机实测**）；网关侧已完成会话时长/成本守护（`LOCAVATAR_GPU_HOURLY_COST_CNY`、心跳 warn、`session_closed` 日志/指标）、健康指标（status/队列/409/重启/丢帧/可选显存·fps）、文档与 SKILL 更新；可选增强（外部 VLM 看帧注入 prompt、多语种、多 GPU 路由）仍需 GPU 侧开发。

---

## 12. 当前实现的已知缺口（诚实清单）

1. **WebCodecs 主路径未实现**：`locAvatarPlayer.ts` 为低延迟 MSE 实现（目标缓冲 1V1 1.0s / 直播 2.0s，seek 限频 2s、溢出/错误 reset 最多 3 次）；WebCodecs 直接消费 fMP4 需要额外解封装（如 mp4box）并自建音视频时钟，留作 Stage 1 之后优化项。
2. **本地垫话缓存**（OPFS/IndexedDB 预渲染垫话 + 音频时钟交叉淡入）未实现，感知开口仍取决于服务端首窗。
3. **补丁 0001–0005 的行为需在 GPU 主机实测**（本地仅完成补丁在固定提交 `ef3e73f4a62cf5e3d6ee0d7aae12f1ae41338db0` 上的顺序应用性与 `py_compile`、探针脚本语法检查）；上线前必须用 `--rtmp --soak 2h` 验收（`media()` 不阻塞事件循环、kill ffmpeg 后 ≤15s 恢复、interrupt 清空 say 排队）。
4. **LiveKit 的 `avatar_publisher`** 为候选实现，尚未在 GPU 主机验证；Gateway 侧 JWT 签发与前端 `livekit-client` 接入已完成，但端到端需 Stage 0 实测确定发布路径（tee vs ffmpeg 解码 vs WHIP）。
5. **bridge 单 WS 会话约束**：LiveKit 模式下若由 `avatar_publisher` 独占 bridge WS，则网关不应再持有媒体订阅（当前网关在 `TRANSPORT=livekit` 时仍会连接 bridge 做会话持有与事件转发，需在 Stage 0 二选一：网关独占 + publisher 走 tee，或网关仅控制面 + publisher 独占 WS）。
6. **不支持的能力**：屏幕共享/摄像头视觉、14 语种、Voice Design、Standby、MOSS 全双工打断/附和/断点续说；前端已隐藏相关入口。
7. **H3 模型包名/构建目录**：`locraftapp/h3-realtime` 已按 pinned commit README 核对；共享 ASR/TTS/VAD 权重在 `locraftapp/vidu-s3-avatar-mini-int4` 包内（`asr/ tts/ vad/`），无需单独下载音频包。
8. **部署工程化**：`server/locavatar-server/Dockerfile`、`Dockerfile.dockerignore`、`deploy/locavatar-bridge.service`、`deploy/docker-entrypoint.sh`、`versions.lock` 与 `provision.sh` 幂等时间戳均已提供（本地脚本语法检查通过），但 **镜像构建（CUDA 编译）与容器内 Stage 0 验收需在目标 GPU 主机实测**；GPU 显存/fps 指标网关已透传可选字段，但补丁 0005 的 status 尚未输出 `gpu_memory_used_mb/gpu_memory_total_mb/gpu_fps`（需 GPU 侧补丁 0006 或 sidecar 上采）；告警仅落地到日志/指标/Admin 显示（尚无外部 IM/邮件通知）。
9. **P2 剩余项（均需 GPU/长期验证，本地未实现）**：补丁 0006 准全双工内核（流式 LLM 首句先出声、去除 12s 硬截断、可配打断阈值/附和独立通道/续说/预渲染垫话）、LiveKit TurnDetector sidecar（仅在 0006 端点/打断不达标时评估）、无头直播 keepalive（`LOCAVATAR_HEADLESS=1`、页面关闭不断流）、WebCodecs 低延迟播放路径（目标 ≤ 0.3s）、多会话/多 GPU 调度（先租约排队，再扩 Hub 为多会话）。
