# Momo 优云智算（CompShare）GPU 部署与 Codex 接入指南

> **本文档写给在优云智算 GPU 实例上执行部署的 Codex（或开发者）**。  
> 只要按本文档拉起端口 `8790` 并通过 `verify_protocol.py` 全部 5 项协议校验，本地 Mac 上的 **Momo 浏览器端工作台（`apps/web` + `apps/gateway`）** 无需改动一行代码即可直接接入！

---

## 一、选卡与镜像两条路线（4090 社区镜像 vs 5090 自建 Pro 镜像）

> **画质真相**：同一套模型权重在 4090 和 5090 上生成的画质 **100% 完全一致**；差别仅在于推理速度（FPS）：
> - `SoulX-FlashHead Lite`（LTX VAE，显存 ~6.4 GB）：单卡 **4090 约 96 FPS** / 单卡 **5090 约 126+ FPS**，绝对零卡顿。
> - `SoulX-FlashHead Pro`（Wan VAE，画质更细腻）：单卡 **4090 仅 ~10.8 FPS**（不够 25 FPS 实时）；单卡 **5090 + CUDA 12.8 + SageAttention** 可逼近实时 25 FPS（双卡 5090 稳 25+ FPS）。

### 路线 A：最快 5 分钟跑通 —— 优云智算 4090 + 社区镜像 `SoulX-FlashHead-图片数字人,支持贴回全身`
1. 在优云智算控制台选择 **RTX 4090 (24GB)** + 该社区镜像创建实例（**务必先确认该镜像允许 SSH 登录，未勾选「仅应用访问」**）。
2. 将本仓库的 `server/flashhead-server/` 目录上传至实例（如 `/root/flashhead-server`）。
3. 交给 Codex 执行：
   - 定位镜像中已有的 `SoulX-FlashHead` 仓库路径和权重路径（`find /root /workspace /opt -maxdepth 4 -iname "*flashhead*"`）；
   - 安装轻量服务依赖：`pip install -r /root/flashhead-server/requirements.txt`；
   - 默认以 **`--model-type lite`** 启动（96 FPS 极速实时），并按需在 `engine.py` 接入镜像自带的全身贴回（paste-back）后处理。

本次验证使用华北一 C 的 v1.0 社区镜像。它将代码和模型放在 `/root/wan`，Python 位于 `/usr/local/miniconda3/envs/py312`。实例重新开机后，可在实例终端直接启动已部署的服务：

```bash
export PATH="/usr/local/miniconda3/envs/py312/bin:$PATH"
python /root/momo/flashhead-server/app.py --host 127.0.0.1 --port 8790 \
  --model-type lite --framing auto-paste --jpeg-quality 78 \
  --repo-dir /root/wan \
  --ckpt-dir /root/wan/models/SoulX-FlashHead-1_3B \
  --wav2vec-dir /root/wan/models/wav2vec2-base-960h
```

> **`--framing auto-paste`（现已默认开启，旧 `--face-crop` 参数亦自动映射到此模式）**：服务端对半身/全身人像自动检测人脸并裁切头颈区域送入 `512×512` 精细推理（保留高清晰口型），附带边缘色调校准与归一化 `pasteBox` 元数据回传浏览器，由浏览器在原始 `1024×1024` 完整人像上做羽化贴回，既保留完整身体/一字肩构图、又避免 4× 带宽膨胀。若需在服务端直接合成整图再回传，可追加 `--paste-back-on-server`。

新建同款实例时，先上传服务目录，再运行 `bash deploy_compshare.sh --mode 4090-community`，脚本会输出适用于当前目录的启动命令。SSH 隧道使用控制台当次显示的主机与端口。

**2026-12-08 实测**。单张 RTX 4090 24 GB、Lite、512×512 JPEG、25 FPS。Mac 通过 SSH 隧道执行 `--require-gpu` 自检，五项全部通过。两段静音生成 48 帧待机循环。1.2 秒音频完整返回 38,400 字节 PCM 和 30 帧，其中完整分片 24 帧、尾包 6 帧。云端回环连续渲染六个 960 ms 分片，RTF 为 0.394–0.405，中位数 0.395。推理期间发送打断，服务端撤销旧话轮用时 0.02 ms，实例内 WebSocket 确认往返 1.4 ms，下一话轮正常返回 24 帧。已提交 GPU 的旧分片会计算完毕并丢弃，在下一分片开始前重置条件帧。Mac 浏览器通过本地网关完成了云端链路自测。

### 路线 B：追求 `Pro` 最高画质 —— 优云智算 RTX 5090 自建专属镜像（约 10 分钟）
1. 在优云智算控制台选择 **RTX 5090 (32GB)** + 官方 **基础镜像（Ubuntu + PyTorch / CUDA 12.8）** 创建实例（按量约 ¥3.2/小时）。
2. 将 `server/flashhead-server/` 上传至实例并执行一键脚本：
   ```bash
   cd /root/flashhead-server
   bash deploy_compshare.sh --mode 5090-fresh --model-type pro --port 8790
   ```
   > **RTX 5090 Blackwell (`sm_120`) 强制环境**：必须使用 `Python 3.10` + `torch==2.7.1`（`cu128` 源）+ `flash_attn==2.8.0.post2` + `sageattention==2.2.0`，旧版 CUDA 12.1/12.4 会报错 `sm_120 not compatible`。
3. 装好并跑通 `verify_protocol.py` 后，可在优云智算控制台点击 **「制作镜像 / 保存自定义镜像」**，以后每次只需 10 秒即可用你自己的 5090 Pro 专属镜像开机！

---

## 二、给 Codex 的具体对齐任务清单

请在 GPU 实例终端中依次完成以下 4 步：

### Step 1：对齐 `engine.py` 与当前版本 `SoulX-FlashHead` 仓库接口
已为你写好 `server/flashhead-server/app.py`（FastAPI + WebSocket 调度层）与 `protocol.py`（二进制编解码），**请勿修改 `protocol.py` 和对外 WebSocket 帧格式**。

请检查实例中实际 `SoulX-FlashHead` 仓库的 `gradio_app_streaming.py` 和 `flash_head/inference.py`，核对并调整 `server/flashhead-server/engine.py` 中的 4 个方法：
1. `_init_real_pipeline()`：按实际 `get_pipeline(...)` 与 `get_infer_params()` 参数签名加载模型（支持 `--model-type pro` 与 `--model-type lite`）；
2. `set_avatar_image(image_bytes, avatar_id)`：调用 `get_base_data(...)` 绑定前端传入的单张人像图，并用 2 段静音预渲染自然呼吸 Idle 帧列表（JPEG bytes）；
3. `infer_slice(pcm16_bytes)`：接收 `16kHz mono PCM S16LE` 音频切片 → 写入 TACC 滚动音频缓存 → 调用 `get_audio_embedding` + `run_pipeline` → 输出 `List[bytes]`（RGB JPEG 帧序列）、`infer_ms` 和 `rtf`；
   - 如果使用 4090 社区镜像的「支持贴回全身」能力，只需把贴回后的完整画面编码为 JPEG（推荐 `512×512` 或 `512×640`，`quality=85`）返回即可。
4. `reset_context()`：收到打断指令时立即清空滚动音频缓存并重置条件帧状态，**绝不重新加载模型权重**（目标 flush 耗时 `< 20 ms`）。

### Step 2：启动服务并验证 `/health`
```bash
export FLASHHEAD_REPO_DIR=/path/to/SoulX-FlashHead
export FLASHHEAD_CKPT_DIR=/path/to/SoulX-FlashHead-1_3B
export FLASHHEAD_WAV2VEC_DIR=/path/to/wav2vec2-base-960h

python app.py --host 0.0.0.0 --port 8790 --model-type pro
# 若单卡 4090 或单卡 5090 测得 Pro 的 RTF > 0.95，改用 --model-type lite
```
验证健康检查：
```bash
curl -s http://127.0.0.1:8790/health
```
期望返回 JSON 包含 `"ok": true, "protocol": "momo-avatar-v1"`。

### Step 3：运行官方协议自检脚本（必过门禁）
```bash
python verify_protocol.py --require-gpu --url ws://127.0.0.1:8790/ws --image /path/to/avatar-simli-portrait.png
```
**必须全部输出 5/5 PASS**：
- `[PASS 1/5] ready`（校验 `protocol == "momo-avatar-v1"`）
- `[PASS 2/5] avatar_ready`
- `[PASS 3/5] idle_loop`（`0x21` 二进制帧）
- `[PASS 4/5] video_chunk`（`0x20` 二进制帧，检查 `rtf`：`< 0.90` 表示可稳定实时流式对话！）
- `[PASS 5/5] interrupt flush ok`

本地可先启动同一个 Python 服务验证协议。在仓库根目录运行 `python server/flashhead-server/app.py --mock --host 127.0.0.1 --port 18790 --model-type lite`。另开终端运行 `python server/flashhead-server/verify_protocol.py --url ws://127.0.0.1:18790/ws --image assets/avatar-simli-portrait.png`。此时握手应显示 `mock-flashhead / CPU Mock`。用 `AVATAR_WS_URL=ws://127.0.0.1:18790/ws pnpm dev:5090` 可在本地工作台执行链路自测。云端验收时加上 `--require-gpu`，并记录真实 GPU 型号和完整分片的 RTF。

### Step 4：检查单卡实时性决策规则
- 如果 `Pro` 实测 **`rtf <= 0.90`（FPS ≥ 28）**：直接保留 `--model-type pro` 对外服务！
- 如果单卡 5090 上 `Pro` 实测 **`rtf > 0.95`**（连续说话会导致队列越积越慢）：
  1. 优先确认 `sageattention==2.2.0` 和 `torch.compile` / BF16 已生效；
  2. 若仍超过 0.95，立即切换 `--model-type lite`（126+ FPS，`rtf < 0.25`）供日常联调，仅在最终录屏高光片段时再临时切双卡 5090 跑 `Pro`。

---

## 三、Momo Avatar Protocol (`momo-avatar-v1`) 规范速查

Momo 本地网关（`apps/gateway`）通过 WebSocket `ws://<host>:8790/ws` 与本服务通信，**文本帧为 JSON 控制信令，二进制帧采用小端（Little-Endian）头**：

### 1. 控制信令（JSON Text Frames）

| 方向 | `type` | 关键字段 | 说明 |
| :--- | :--- | :--- | :--- |
| Gateway → GPU | `hello` | `protocol: "momo-avatar-v1"` | 握手探测 |
| GPU → Gateway | `ready` | `protocol`, `backend`, `model_type`, `gpu`, `fps`, `slice_frames`, `slice_ms`, `benchmark_fps`, `benchmark_rtf` | 上报服务能力与基准 |
| Gateway → GPU | `set_avatar` | `avatar_id`, `image_base64`, `model_type`, `request_idle: true` | 绑定人像并触发 Idle 呼吸预烘焙 |
| GPU → Gateway | `avatar_ready` | `avatar_id`, `bake_ms`, `idle_frames` | 通知人像就绪，随后发 `0x21` 二进制帧 |
| Gateway → GPU | `interrupt` | `run_id`, `turn_id` | **全双工打断**：立即清空该 `run_id` 待推理队列并重置 TACC |
| GPU → Gateway | `interrupted` | `run_id`, `turn_id`, `flush_ms` | 确认清队列完成 |
| Gateway → GPU | `end_turn` | `run_id`, `turn_id` | 刷出当前话轮末尾不足一整块的尾音 |

### 2. 媒体二进制帧（Binary Frames, Little-Endian）

- **`0x30` 音频输入（Gateway → GPU）**：
  ```text
  [0x30 (1B)] [metaLen (uint32 LE)] [metaJSON UTF-8] [raw 16kHz mono PCM S16LE bytes]
  metaJSON: {"run_id": "...", "turn_id": "...", "chunk_id": "...", "sample_rate": 16000}
  ```
- **`0x20` 音画锁步输出块（GPU → Gateway → Browser 零拷贝透传）**：
  ```text
  [0x20 (1B)] [metaLen (uint32 LE)] [metaJSON UTF-8] [audioLen (uint32 LE)] [pcm16 bytes] [frameCount (uint16 LE)] ([frameLen (uint32 LE)] [JPEG bytes]) * frameCount
  metaJSON: {"runId":"...","turnId":"...","chunkIds":["1","2"],"chunkSeq":1,"fps":25,"sampleRate":16000,"width":512,"height":512,"mime":"image/jpeg","inferMs":380.2,"rtf":0.396,"backend":"soulx-flashhead"}
  ```
- **`0x21` 自然呼吸待机循环包（GPU → Gateway → Browser 零拷贝透传）**：
  ```text
  [0x21 (1B)] [metaLen (uint32 LE)] [metaJSON UTF-8] [frameCount (uint16 LE)] ([frameLen (uint32 LE)] [JPEG bytes]) * frameCount
  metaJSON: {"avatarId":"...","fps":25,"width":512,"height":512,"mime":"image/jpeg","pingPong":true,"backend":"soulx-flashhead"}
  ```

---

## 四、把优云智算 GPU 接入本地 Momo 浏览器工作台

### 方式 1：SSH 隧道直连（最推荐，零防火墙/HTTPS 代理坑）
1. 在本地 Mac 终端运行（端口与主机替换为你优云智算实例详情页的 SSH 指令，容器默认端口通常为 `23` 或动态映射端口）：
   ```bash
   ssh -p <SSH端口> -N -L 8790:127.0.0.1:8790 root@<优云实例域名或IP>
   ```
2. 本地 Momo 目录启动网页工作台（不启动 Mock 占位服务）：
   ```bash
   cd Momo
   pnpm dev:5090
   ```
3. 浏览器打开 `http://127.0.0.1:5173`，右上角状态栏会自动变为 **`soulx-flashhead (PRO/LITE)` 在线**，直接点 **「⚡ 链路自测」** 或 **「▶ 开始全双工通话」** 即可！

### 方式 2：优云智算公网放行端口直连
1. 在优云智算控制台实例操作 → **「配置开放端口 / 编辑防火墙规则」** → 放行 **TCP `8790`**。
2. 浏览器打开 `http://127.0.0.1:5173`，在右侧「渲染后端」输入框填入：
   - 独立外网 IP 实例：`ws://<外网IP>:8790/ws`
   - 平台域名映射实例：`wss://8790-<实例ID>-s1.pod.compshare.cn/ws`
3. 点击 **「重连」** 即可即时切换，无需重启本地服务。
