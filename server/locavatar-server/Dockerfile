# syntax=docker/dockerfile:1.7
#
# Momo LocAvatar bridge image: CUDA 12.8 runtime + patched bridge + native engines.
#
# Build from the repository root (the native engines are compiled for CUDA_ARCH,
# 120 = RTX 5090 / sm_120, 89 = RTX 4090 / sm_89):
#
#   docker build -f server/locavatar-server/Dockerfile \
#     --build-arg CUDA_ARCH=120 -t momo-locavatar:sm120 .
#
# Run on the GPU host (host networking keeps the bridge bound to 127.0.0.1 and
# lets the gateway / SSH tunnel reach it exactly like the bare-metal setup):
#
#   docker run --rm --gpus all --network host \
#     -v /data/locavatar/models:/data/locavatar/models \
#     -v /data/locavatar/locavatar.env:/data/locavatar/locavatar.env:ro \
#     -v /data/locavatar/portrait.png:/data/locavatar/portrait.png:ro \
#     momo-locavatar:sm120
#
# Populate the model volume once (Vidu S3 + H3 + WearAct + Loxi, >=250GB):
#
#   docker run --rm --network host \
#     -v /data/locavatar/models:/data/locavatar/models \
#     --entrypoint bash momo-locavatar:sm120 \
#     /opt/momo/server/locavatar-server/provision.sh \
#       --skip-host-check --skip-apt --skip-build \
#       --work-dir /data/locavatar --models-dir /data/locavatar/models \
#       --arch 120 --env-file /data/locavatar/locavatar.env
#
# NOTE: requires an NVIDIA GPU host (driver >= R570, nvidia-container-toolkit);
#       validate the built image with verify_locavatar.py before production use.

ARG CUDA_VERSION=12.8.1
ARG UBUNTU_VERSION=22.04

# ---------------------------------------------------------------- builder
FROM nvidia/cuda:${CUDA_VERSION}-devel-ubuntu${UBUNTU_VERSION} AS builder
ARG CUDA_ARCH=120
ENV DEBIAN_FRONTEND=noninteractive \
    LOCAVATAR_SKIP_GPU_CHECK=1 \
    HF_ENDPOINT=https://hf-mirror.com

RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends \
      ca-certificates git curl ffmpeg build-essential ninja-build cmake \
      python3 python3-venv python3-pip libsndfile1 \
    && rm -rf /var/lib/apt/lists/*

COPY server/locavatar-server /opt/momo/server/locavatar-server

# Clone pinned upstream, apply patches 0001-0005, create the torch cu128 venv and
# build vidu_generate + h3_stream_daemon for CUDA_ARCH. Models are NOT baked in:
# they live on the mounted NVMe volume (/data/locavatar/models).
RUN bash /opt/momo/server/locavatar-server/provision.sh \
      --work-dir /data/locavatar \
      --models-dir /data/locavatar/models \
      --arch "${CUDA_ARCH}" \
      --skip-host-check --skip-apt --skip-models

# ---------------------------------------------------------------- runtime
FROM nvidia/cuda:${CUDA_VERSION}-runtime-ubuntu${UBUNTU_VERSION} AS runtime
ENV DEBIAN_FRONTEND=noninteractive \
    LOCAVATAR_HOME=/opt/momo/server/locavatar-server \
    LOCAVATAR_ENV_FILE=/data/locavatar/locavatar.env \
    LOCAVATAR_WORK_DIR=/data/locavatar \
    LOCAVATAR_MODELS_DIR=/data/locavatar/models \
    HF_ENDPOINT=https://hf-mirror.com

RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends \
      ca-certificates curl ffmpeg libsndfile1 python3 python3-venv python3-pip \
    && rm -rf /var/lib/apt/lists/*

COPY --from=builder /data/locavatar /data/locavatar
COPY server/locavatar-server /opt/momo/server/locavatar-server
COPY server/locavatar-server/deploy/docker-entrypoint.sh /usr/local/bin/locavatar-entrypoint
RUN chmod +x /usr/local/bin/locavatar-entrypoint \
      /opt/momo/server/locavatar-server/*.sh

VOLUME ["/data/locavatar/models"]
EXPOSE 8894

# Patch 0003/0005 accepts the token only via Authorization header (never query string).
HEALTHCHECK --interval=30s --timeout=5s --start-period=180s --retries=3 \
  CMD ["bash", "-c", "source \"${LOCAVATAR_ENV_FILE:-/data/locavatar/locavatar.env}\" 2>/dev/null || true; curl -fsS -H \"Authorization: Bearer ${LOCAVATAR_BRIDGE_TOKEN:-}\" \"http://127.0.0.1:${LOCAVATAR_PORT:-8894}/api/avatar-live/status\" >/dev/null"]

ENTRYPOINT ["/usr/local/bin/locavatar-entrypoint"]
