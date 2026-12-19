---
name: momo
description: Deploy, configure, and customize Momo — an open-source full-duplex AI digital human workbench & live-streaming studio powered by MOSS-Live 1.1 (real-time voice, semantic barge-in, 14-language support, screen/camera vision, proactive broadcast), SoulX-FlashHead (1V1 private GPU), and optional Vidu S2/S3 (Douyin-style live room with danmaku webhook & RTMP streaming). Also supports an optional LocAvatar digital-human kernel (Vidu S3 / SenseNova-Realita H3 on a private Linux RTX 5090, fMP4 over WS/MSE or LiveKit SFU via BRAIN_BACKEND=locavatar). Use when the user wants to set up Momo locally, connect a cloud 4090/5090 GPU, switch the brain backend to LocAvatar, wire live danmaku/gifts, configure RTMP streaming, or customize AI anchor personas & voices.
license: MIT
metadata:
  author: gnipbao
  project: momo
  version: "0.1.0"
---

# Momo Agent Skill

Help the user install, configure, run, and extend **Momo** cleanly without ever exposing secrets or incurring accidental cloud billing.

## Architecture at a Glance

- **Core Brain (`MOSS-Live 1.1`)**: Full-duplex audio + live vision WebSocket engine (`wss://api.mosi.cn/v1/realtime`). Handles real-time listening while speaking, semantic barge-in (`1.44%` pause-interruption rate in official FDB v1), breakpoint resume, 14 languages, screen/camera vision, proactive broadcast (`response.create`), and Standby low-power wake.
- **Mode 1 — Personal 1V1 Companion (`apps/web` + `apps/gateway` + `SoulX-FlashHead`)**: Full-screen phone-call style companion for language practice, late-night chat, and screen/camera co-pilot. Works out of the box with `apps/mock-avatar` (0 GPU) or connects via SSH tunnel (`ws://127.0.0.1:8790/ws`) to `server/flashhead-server` on an RTX 4090/5090.
- **Mode 2 — Douyin-Style Live Room (`apps/web` + `apps/gateway` + optional `Vidu` + `RTMP`)**: Vertical live stage with priority danmaku queue, gift combo coalescing, voice-triggered body actions, cold-room auto warm-up, external webhook ingestion (`POST /api/danmaku`), and optional RTMP live push.
- **Optional Kernel — LocAvatar (`BRAIN_BACKEND=locavatar`)**: LocAvatar (`locraftapp/locavatar`, `apps/web/server/vidu_live.py`, port `8894`) replaces MOSS-Live as the digital-human kernel (Silero VAD → SenseVoice ASR → LLM → MOSS-TTS-Nano → Vidu S3 or SenseNova-Realita H3 native C++/CUDA engine, H.264 2.1Mbps + AAC 96kbps fMP4). The gateway keeps the Momo shell via a singleton `LocAvatarHub` fan-out (BIN_TAG `0x40`) and `say(text)` for danmaku/speech; the browser plays via a low-latency MSE player, or optionally via a LiveKit SFU (`TRANSPORT=livekit`, gateway-issued JWT + `livekit-client` + GPU-side `avatar_publisher`). Capabilities NOT provided in this mode: screen/camera vision, 14 languages (zh/en only), Voice Design, Standby, semantic full-duplex barge-in. MOSS remains default; switching back is just `BRAIN_BACKEND=moss`.

## Quick Setup Workflow

1. **Clone & Install**
   ```bash
   git clone https://github.com/gnipbao/Momo.git
   cd Momo
   pnpm install
   cp .env.example .env
   ```
2. **Configure `.env` (never hardcode or print keys)**
   - Required: `MOSS_API_KEY` from `https://platform.vidu.cn` (`MOSS_MODEL=moss-live-1.1`).
   - Optional: `VIDU_API_KEY` from `https://platform.vidu.cn` only if the user wants Vidu live-room motion rendering; leave empty for 0-credit voice rehearsal and 1V1 mode.
3. **Start Locally (Zero GPU)**
   ```bash
   pnpm dev
   ```
   Open `http://127.0.0.1:5173` and click `⚡ 测音画链路` first to verify audio/video sync at 0 API cost.
4. **Connect Private Cloud GPU (RTX 4090 / 5090 for 1V1 Real-Time Lip-Sync)**
   - Follow `docs/COMPSHARE_CODEX_GUIDE.md` and run `server/flashhead-server/deploy_compshare.sh`.
   - Tunnel port `8790` to local machine:
     ```bash
     ssh -p <SSH_PORT> -N -L 8790:127.0.0.1:8790 root@<GPU_HOST>
     pnpm dev:5090
     ```
5. **Feed Live Danmaku / Gifts from External Platforms (Douyin / Bilibili / Custom Bots)**
   Send HTTP JSON to the local gateway (`http://127.0.0.1:8787/api/danmaku`):
   ```bash
   curl -X POST http://127.0.0.1:8787/api/danmaku \
     -H "Content-Type: application/json" \
     -d '{"user":"观众小李","content":"主播用英语夸我一句！","danmakuType":"chat"}'
   ```
   Supported `danmakuType`: `"chat"`, `"gift"` (with `"gift"` and `"count"`), `"superchat"`, `"enter"`.
6. **Live Streaming via RTMP**
   - In Live Room (`微度 & 1.1` tab), paste your platform's RTMP push URL (`rtmp://push.example.com/live/<stream_key>`) into the RTMP field before clicking Go Live, or capture the clean full-screen stage (`⛶ 全屏沉浸`) via OBS Virtual Camera / Browser Source.

## Optional LocAvatar Kernel Workflow

Use this only when the user explicitly wants LocAvatar as the digital-human kernel (MOSS path stays the default):

1. **Provision the GPU host (Linux + RTX 5090 32GB target; RTX 4090 24GB budget tier)**
   - Requirements: Ubuntu 22.04/24.04, CUDA 12.8 (R570+ driver), Python 3.10 + `torch==2.8.0(cu128)`, CMake ≥ 3.25, Ninja, C++20, FFmpeg/FFprobe, Node ≥ 22, ≥ 250GB NVMe data disk, ≥ 32GB RAM.
   - Pin the upstream commit in `server/locavatar-server/UPSTREAM_COMMIT` (checked-in SHA `ef3e73f4a62cf5e3d6ee0d7aae12f1ae41338db0`, the base for patches 0001–0005); re-pin only when bumping upstream.
   - Run `bash server/locavatar-server/provision.sh --work-dir /data/locavatar --models-dir /data/locavatar/models --arch 120` (clones upstream, applies the 5 patches 0001–0005 in `patches/`, builds Vidu S3 + H3, downloads models, writes `/data/locavatar/locavatar.env` with mode 600). Versions (torch 2.8.0 / torchvision 0.23.0 / cu128 index / model bundle ids) come from `server/locavatar-server/versions.lock`; completed stages leave stamps under `${WORK_DIR}/.provision` and are skipped on re-run (`--force` redoes them, `--skip-host-check` is for container builds). Use `--arch 89` for RTX 4090. Set `HF_ENDPOINT=https://hf-mirror.com` if Hugging Face is slow.
   - Alternative: build `server/locavatar-server/Dockerfile` (CUDA 12.8 devel→runtime, models mounted at `/data/locavatar/models`, `HEALTHCHECK` hits `/api/avatar-live/status` with Bearer token) and run with `--gpus all --network host` so the bridge stays on `127.0.0.1:8894`. Image build and Stage 0 validation still require the target GPU host.
2. **Start the bridge (loopback only)**
   ```bash
   export LOCAVATAR_ENV_FILE=/data/locavatar/locavatar.env
   bash server/locavatar-server/run_bridge.sh
   ```
   `run_bridge.sh` refuses non-loopback `--host`; never expose 8894 publicly. Keep it alive with the systemd template `server/locavatar-server/deploy/locavatar-bridge.service` (`EnvironmentFile`, `Restart=on-failure`, journald, basic sandboxing; see `server/locavatar-server/README.md`).
3. **Verify (`verify_locavatar.py`)**
   ```bash
   python3 server/locavatar-server/verify_locavatar.py \
     --url http://127.0.0.1:8894 --token "$LOCAVATAR_BRIDGE_TOKEN" --assert-auth \
     --seconds 10 --min-fps 24 --max-say-ms 3.5 --http-say
   ```
   Checks: `status` readiness + patch fields (`session_active/queue_depth/current_turn/rtmp_active/rtmp_dropped/rtmp_restarts/say_dropped`), token 401/200 (Authorization header only), fMP4 init (`ftyp+moov`) and `moof` frame rate/bitrate, second WS gets 409, `{"type":"say"}` events and first-window latency, session release after WS close (or `/session/close`), optional RTMP toggle (`--rtmp-url ... --rtmp`) and `--soak 2h` gate.
4. **Point Momo at LocAvatar**
   - In `.env`: `BRAIN_BACKEND=locavatar`, `TRANSPORT=ws` (or `livekit`), `LOCAVATAR_BRIDGE_URL=http://127.0.0.1:8894`, `LOCAVATAR_BRIDGE_TOKEN=<same as bridge LOCAVATAR_BRIDGE_TOKEN>`, `LOCAVATAR_LANGUAGE=zh|en`, `LOCAVATAR_ENGINE=vidu|h3`, `LOCAVATAR_SIZE=384x2` (5090 can use `480x2`; 4090 `288x2`/`384x2`), `LOCAVATAR_LLM_ENDPOINT/MODEL/API_KEY`, `LOCAVATAR_LIVE_USE_LLM=true`, `LOCAVATAR_GPU_HOURLY_COST_CNY=3.2` (cost estimates; 0 disables figures), `LOCAVATAR_GPU_COST_WARN_MINUTES=60` (long-session warning). `MOSS_API_KEY` is no longer required in this mode.
   - Per-mode backends: set `BRAIN_BACKEND_1V1=moss` and `BRAIN_BACKEND_LIVE=locavatar` to keep full-duplex MOSS for 1V1 while the live room uses LocAvatar (`gateway.hello.backends` exposes the matrix; the UI picks per `appMode`).
   - Gateway security: set `MOMO_API_TOKEN` (all `/api/*` except `/api/health`, `/`, `/assets/*` require `Authorization: Bearer` / `X-Momo-Token`; WS upgrade also accepts `?token=`; Vite proxy, `scripts/douyin-danmaku-bridge.mjs` and the web UI pick it up). `MOMO_ALLOWED_ORIGINS` is a comma-separated CORS/WS Origin whitelist (defaults to local dev origins). Empty token logs a boot warning and keeps legacy behaviour.
   - Session lease: the first `session.start` WS owns the single GPU session (`ownerId`); non-owner `session.start`/`locavatar.say`/`locavatar.cancel` return 403; `POST /api/locavatar/close` releases the caller's subscription, `{force:true}` force-closes; `POST /api/locavatar/rtmp` only accepts hosts in `LIVE_RTMP_ALLOW_HOSTS` or the configured `LIVE_RTMP_*` URL.
   - Optional LiveKit: `TRANSPORT=livekit`, `LIVEKIT_URL=ws://127.0.0.1:7880`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, `LIVEKIT_ROOM=momo`. Room is forced to `LIVEKIT_ROOM`; 1V1 active owner gets `role=publisher`, live/stage/admin get `role=subscriber`; the browser keeps MSE playing until the LiveKit video track attaches, then sends `locavatar.media.mode=livekit` (gateway pauses `0x40` fan-out for that WS). The gateway remains the sole bridge WS owner in this phase — `server/locavatar-server/avatar_publisher/` is experimental and must not run alongside it. Fallback is `TRANSPORT=ws`.
   - Tunnel from the local machine: `ssh -p <SSH_PORT> -N -L 8787:127.0.0.1:8787 -L 8894:127.0.0.1:8894 root@<GPU_HOST>` (prefer Tailscale/WireGuard for media; SSH only for control plane).
   - Start `pnpm dev:5090` (or `pnpm dev`), open `http://127.0.0.1:5173`: the UI auto-detects `gateway.hello.backends`, hides unsupported controls, shows `LocAvatar · Vidu S3` state, and displays the `Vidu S3 · AI 合成` watermark.
5. **Live room / RTMP in LocAvatar mode**
   - Danmaku/gifts/SC/cold-room warm-up reuse the priority queue (pending cap 16, batch 4, say pacing 2.5s, say queue 6) but compose a 1–2 sentence line through `LOCAVATAR_LLM_*` (`LOCAVATAR_LIVE_USE_LLM`, 1.5s timeout -> template fallback) and then call `LocAvatarHub.say(text, interrupt)`; `POST /api/live/instruct` is composed as a director line (not read verbatim). Live mode does not open the browser mic (bridge owns continuous capture, avoiding `turn_lock` contention). `/stage?autostart=1` auto-starts after `gateway.hello`.
   - `POST /api/locavatar/say`, `POST /api/locavatar/rtmp {on, url}`, `POST /api/locavatar/close`, `GET /api/locavatar/status` are the gateway entry points; `GET /api/metrics` exposes phase/subscribers/queueDepth/drops/reconnects/RTMP/llm timing plus GPU session gauges (`session_open/session_duration_ms/session_last_ms/session_closes/session_seconds_accum/session_cost_cny_current/session_cost_cny_accum/session_hourly_cost_cny`), `bridge_conflicts` (409 count) and optional `gpu_memory_used_mb/gpu_memory_total_mb/gpu_fps` (only when the bridge status provides them; patch 0005 does not yet). `/admin` shows session duration / estimated cost / GPU fields.
   - RTMP is pushed from the GPU host by the patch 0004/0005 `RtmpTee` (`ffmpeg -f mp4 -i pipe:0 -c copy -f flv <url>` with an async bounded queue + restarts); keep `LIVE_RTMP_*` only in gateway `.env`, log URLs redacted.
6. **Stage 0 Go/No-Go gates (must run on a real RTX 5090 before broader rollout)**
   - ≥ 768×1024 equivalent @ ≥ 24fps, TTFF p95 ≤ 3.5s (H3 ≤ 1.5s), `say()` first window ≤ 1.5s, same-region RTT p95 ≤ 50ms, playback buffer ≤ 0.3s (WebCodecs, not implemented yet) / MSE target 1.0s (1V1) and 2.0s (live), perceived onset ≤ 0.7s, 2h stability with sessions released (no 409 lock). Full guide: `docs/LOCAVATAR_GPU_GUIDE.md`.
7. **Quality gates locally**: `pnpm typecheck`, `pnpm build`, `pnpm test` (node --test: gateway danmaku queue/Hub state machine/LiveKit JWT/auth/resampler, web playout policy); CI `.github/workflows/ci.yml` runs all three.
8. **Remaining P2 items (GPU/soak validation only, not implemented locally)**: patch 0006 quasi-full-duplex kernel (streaming LLM/TTS sentence chunks, no 12s hard cut, tunable barge-in threshold, backchannel channel, resume-after-interrupt, cached filler lines), optional LiveKit TurnDetector sidecar, headless 24/7 live mode (`LOCAVATAR_HEADLESS=1` keepalive), WebCodecs low-latency playback (≤ 0.3s), multi-session/multi-GPU scheduling, bridge-side GPU memory/fps status fields. Locally shipped: Dockerfile/systemd template/`versions.lock`/provision stamps, cost guardrail (session duration + estimated cost logs/warn/metrics/Admin), 409/session metrics.

## Safety & Cost Guardrails

- Never print, commit, or log raw `MOSS_API_KEY`, `VIDU_API_KEY`, `LOCAVATAR_LLM_API_KEY`, `LIVEKIT_API_SECRET`, bridge `LOCAVATAR_BRIDGE_TOKEN`, or RTMP stream keys.
- Never start a paid Vidu session automatically without explicit user confirmation.
- Keep **1V1 mode** strictly isolated from Vidu billing (`1V1` only uses `SoulX-FlashHead` or pure MOSS voice).
- **LocAvatar bridge binds `127.0.0.1:8894` only** — never open 8894 or WebRTC ports to the public internet; use SSH tunnel/Tailscale, enable `--token`, and set `LOCAVATAR_BRIDGE_TOKEN` to match. Never log or send LLM keys to the browser.
- **Compliance**: Vidu S3 Community License is limited to the Applicable Territory (excludes EU/UK/US/KR) and requires keeping the `Vidu S3` attribution and AI-synthesized label in commercial UI; do not remove third-party NOTICE/license files; > $1M annual affiliated revenue requires written authorization. For EU/UK/US/KR use H3 and re-check MiniMax H3 Community License.
- Cost guardrail: an RTX 5090 is roughly ¥3.2/h on-demand (24/7 ≈ ¥2300/month, check cloud pricing); keep a custom image + persistent model volume and an idle auto-shutdown script; 1V1 on-demand, live room long-lease only when needed. One GPU = one active session; never expect concurrent sessions on a single card. In the gateway, set `LOCAVATAR_GPU_HOURLY_COST_CNY` so every closed session logs duration + estimated cost, sessions longer than `LOCAVATAR_GPU_COST_WARN_MINUTES` emit warnings, and `/api/metrics` / `/admin` expose `session_*` gauges.
