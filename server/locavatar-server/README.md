# LocAvatar GPU server (Momo digital-human kernel)

Remote RTX 5090 (Blackwell, sm_120) deployment assets for the LocAvatar bridge that the
Momo gateway talks to (`BRAIN_BACKEND=locavatar`). See also
[`docs/LOCAVATAR_GPU_GUIDE.md`](../../docs/LOCAVATAR_GPU_GUIDE.md) for the full runbook,
Stage 0 acceptance gate and cost guardrails.

## Layout

| File | Purpose |
| --- | --- |
| `UPSTREAM_COMMIT` | Repo URL + pinned LocAvatar sha (`ef3e73f4a62cf5e3d6ee0d7aae12f1ae41338db0`) |
| `versions.lock` | Locked toolchain/runtime versions (torch 2.8.0, torchvision 0.23.0, cu128 index, fallback pip deps, model bundle ids) read by `provision.sh` |
| `provision.sh` | Ubuntu 22.04/24.04 + CUDA 12.8 + locked torch (cu128) + CMake/Ninja/C++20 + FFmpeg + Node>=22 provisioning, clone, patch, build, model download, env file. Idempotent via stamps in `${WORK_DIR}/.provision` (`--force` redoes a stage; `--skip-host-check` for container builds) |
| `Dockerfile` + `Dockerfile.dockerignore` | Multi-stage CUDA 12.8 devel→runtime image: clones/pins, applies patches, builds engines, runs `run_bridge.sh`, mounts models at `/data/locavatar/models`, `HEALTHCHECK` hits `/api/avatar-live/status` with Bearer token |
| `deploy/locavatar-bridge.service` | systemd unit template (EnvironmentFile, restart on failure, journald, basic sandboxing) |
| `deploy/docker-entrypoint.sh` | Container entrypoint: sources env file, optional model download (`LOCAVATAR_DOWNLOAD_MODELS=1`), execs `run_bridge.sh` |
| `run_bridge.sh` | Starts the patched `apps/web/server/vidu_live.py` bound to `127.0.0.1:8894` |
| `patches/0001-say.patch` | `say(text)` text-driven turns, turn queue, `{"type":"say"}` WS frame, `POST /api/avatar-live/say`, `say_start`/idle events |
| `patches/0002-persona.patch` | `system_prompt` + `history_limit` from the first dialogue frame, replacing the hard-coded `DIALOGUE_PROMPTS` |
| `patches/0003-session-auth.patch` | `Authorization: Bearer` token auth (`LOCAVATAR_BRIDGE_TOKEN`), `POST /api/avatar-live/session/close`, `session_active/owner` status fields, stale-session 409 recovery |
| `patches/0004-rtmp.patch` | fMP4 → RTMP tee (`ffmpeg -f mp4 -i pipe:0 -c copy -f flv`), `POST /api/avatar-live/rtmp`, `rtmp_active` status |
| `patches/0005-runtime-hardening.patch` | Async `RtmpTee` (bounded 256 queue + writer task, drop-oldest `rtmp_dropped`, backoff restarts `rtmp_restarts`, init replay, requires active session), `say_queue` limit 16 + `say_dropped` + interruptible wait, `hmac.compare_digest` token on `/status` too, header-only token, status fields |
| `verify_locavatar.py` | Acceptance probe: status, token auth, fMP4 init/moof cadence, 409 single-session, `say()` latency, session release, RTMP on/off (`--rtmp`/`--rtmp-url`), `--soak 2h` gate |
| `avatar_publisher/` | LiveKit `avatar_publisher` design + candidate implementation (Stage 0 open item) |

The patches are unified diffs generated against the pinned `apps/web/server/vidu_live.py`
snapshot (`ef3e73f4a62cf5e3d6ee0d7aae12f1ae41338db0`) and verified to apply in order
`0001 → 0005` with `git apply -p1`; the patched file compiles (`python -m py_compile`).

## Quick start on the GPU host

```bash
# 1. UPSTREAM_COMMIT is already pinned to ef3e73f4a62cf5e3d6ee0d7aae12f1ae41338db0.
# 2. Provision (installs, clones, applies 0001-0005, builds vidu_generate + h3_stream_daemon, downloads weights):
bash server/locavatar-server/provision.sh \
  --work-dir /data/locavatar --models-dir /data/locavatar/models --arch 120
#    RTX 4090 (24GB): --arch 89 (drop nvfp4 weights; Vidu 288x2/384x2 only, no 480x2 residency)

# 3. Start the bridge (binds 127.0.0.1:8894 only).
export LOCAVATAR_ENV_FILE=/data/locavatar/locavatar.env
bash server/locavatar-server/run_bridge.sh

# 4. Probe it from the same host (or through the SSH tunnel).
python3 server/locavatar-server/verify_locavatar.py \
  --url http://127.0.0.1:8894 --token "$LOCAVATAR_BRIDGE_TOKEN" --assert-auth \
  --seconds 10 --min-fps 24 --max-say-ms 3.5
# GPU launch gate: RTMP on + 2h soak (monitor max frame gap, drops, restarts)
python3 server/locavatar-server/verify_locavatar.py \
  --url http://127.0.0.1:8894 --assert-auth --rtmp-url "rtmp://..." --rtmp --soak 2h
```

On the operator laptop, tunnel the gateway/bridge without exposing 8894:

```bash
ssh -N -L 8787:127.0.0.1:8787 -L 8894:127.0.0.1:8894 user@gpu-host
```

## systemd unit (auto-restart, logs to journald)

The template lives in [`deploy/locavatar-bridge.service`](deploy/locavatar-bridge.service):

```bash
sudo install -m 0644 server/locavatar-server/deploy/locavatar-bridge.service \
  /etc/systemd/system/locavatar-bridge.service
sudo systemctl daemon-reload
sudo systemctl enable --now locavatar-bridge
journalctl -u locavatar-bridge -f
```

It sources `/data/locavatar/locavatar.env` (chmod 600, secrets never inlined), restarts on
failure, logs to journald, and runs as the `momo` user that owns `/data/locavatar`.

## Docker image (CUDA 12.8 runtime + patched bridge)

The image is built from the repo root and uses host networking so the bridge still binds
`127.0.0.1:8894` (never exposed publicly). Model weights stay on the NVMe volume.

```bash
# 1. Build (CUDA_ARCH 120 = RTX 5090 / sm_120, 89 = RTX 4090 / sm_89)
docker build -f server/locavatar-server/Dockerfile \
  --build-arg CUDA_ARCH=120 -t momo-locavatar:sm120 .

# 2. Populate the model volume once (>=250GB; Vidu S3 + H3 + asr/tts/vad)
docker run --rm --network host \
  -v /data/locavatar/models:/data/locavatar/models \
  --entrypoint bash momo-locavatar:sm120 \
  /opt/momo/server/locavatar-server/provision.sh \
    --skip-host-check --skip-apt --skip-build \
    --work-dir /data/locavatar --models-dir /data/locavatar/models \
    --arch 120 --env-file /data/locavatar/locavatar.env

# 3. Run (GPU host, driver >= R570 + nvidia-container-toolkit)
docker run --rm --gpus all --network host \
  -v /data/locavatar/models:/data/locavatar/models \
  -v /data/locavatar/locavatar.env:/data/locavatar/locavatar.env:ro \
  -v /data/locavatar/portrait.png:/data/locavatar/portrait.png:ro \
  momo-locavatar:sm120
```

Building the image compiles CUDA kernels for `CUDA_ARCH` and needs no GPU at build time
(`--skip-host-check`); **validating the image (`verify_locavatar.py`, Stage 0) still requires
the target GPU host**. See `docs/LOCAVATAR_GPU_GUIDE.md` for the full runbook.

## Custom image / model volume

- After `provision.sh` succeeds, stop the instance and save a custom image. Name it per GPU arch
  (`locavatar-vidu-s3-sm120` for RTX 5090, `locavatar-vidu-s3-sm89` for RTX 4090): CUDA binaries
  and weight caches are arch-bound and must be rebuilt when the card model changes.
- Put model bundles on a separate NVMe data volume (≥250GB for Vidu + H3 + WearAct + Loxi)
  and mount it at `/data`; the shared ASR/TTS/VAD weights live inside the Vidu S3 bundle
  (`asr/ tts/ vad/`), so no separate audio download is needed. The weight cache belongs on
  that NVMe.
- Mainland China networks: keep `HF_ENDPOINT=https://hf-mirror.com` and bake the downloaded weights
  into the image/volume so restarts never re-download.
- The bridge must never be reachable from the public internet. Bind `127.0.0.1`, reach it through
  an SSH tunnel, Tailscale/WireGuard, or a TLS reverse proxy with authentication.

## Regenerating patches when upstream drifts

```bash
cd /data/locavatar/locavatar
git apply --reject ../../../server/locavatar-server/patches/0001-say.patch   # resolve *.rej by hand
git diff apps/web/server/vidu_live.py > server/locavatar-server/patches/0001-say.patch
```

Only `apps/web/server/vidu_live.py` is patched, and the Momo gateway only depends on the
stable bridge surface (`/api/avatar-live/stream`, `/api/avatar-live/status`, `/say`,
`/session/close`, `/rtmp`, WS text `{"type":"say"}` and the `stage` events).

## Licence / compliance notes

- Vidu S3 Community License: usable in the Applicable Territory (mainland China included);
  commercial UI must keep the "Vidu S3" attribution and the AI-generated marker; annual
  affiliated revenue above USD 1M requires written permission; do not remove AI labels.
- H3 uses the MiniMax H3 Community License (re-check before shipping outside China).
- Keep upstream NOTICE/licence files intact when building the image.
