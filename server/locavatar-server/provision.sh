#!/usr/bin/env bash
set -euo pipefail

# Momo LocAvatar GPU provisioner (Ubuntu 22.04/24.04 + NVIDIA CUDA 12.8).
#
# Target host: single RTX 5090 32GB (sm_120) rented cloud instance or owned server.
# What it does:
#   1. Checks GPU / driver / CUDA 12.8 / CMake>=3.25 / Ninja / C++20 / FFmpeg / Node>=22
#   2. Clones locraftapp/locavatar and checks out the commit pinned in UPSTREAM_COMMIT
#   3. Applies the five Momo bridge patches (say / persona / session-auth / rtmp / runtime-hardening)
#   4. Creates a Python 3.10 venv with torch==2.8.0 (cu128) and the bridge deps
#   5. Builds the native engines (vidu_generate + h3_stream_daemon) with
#      -DLOCAVATAR_BUILD_VIDU_S3=ON -DLOCAVATAR_BUILD_H3=ON
#   6. Downloads the model bundles via HF_ENDPOINT mirror
#   7. Writes an env file consumed by run_bridge.sh (and the systemd unit)
#
# Usage:
#   bash provision.sh \
#     --work-dir /data/locavatar \
#     --models-dir /data/locavatar/models \
#     --arch 120            # 120 for RTX 5090, 89 for RTX 4090 (drop nvfp4 weights)
#     [--skip-models] [--skip-build] [--skip-apt] [--skip-host-check] [--force]
#
# Re-running is safe: the clone, venv, native build, model download and patch
# application are idempotent. Completed stages leave stamps under
# ${WORK_DIR}/.provision so a re-run skips them (pass --force to redo).
# Versions (torch/torchvision/CUDA index/model ids) come from versions.lock.
# --skip-host-check is for container image builds (no GPU visible at build time).

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORK_DIR="${LOCAVATAR_WORK_DIR:-/data/locavatar}"
MODELS_DIR="${LOCAVATAR_MODELS_DIR:-/data/locavatar/models}"
REPO_DIR="${LOCAVATAR_REPO_DIR:-/data/locavatar/locavatar}"
ENV_FILE="${LOCAVATAR_ENV_FILE:-/data/locavatar/locavatar.env}"
ARCH="${LOCAVATAR_CUDA_ARCH:-120}"
BRIDGE_PORT="${LOCAVATAR_PORT:-8894}"
SKIP_MODELS=0
SKIP_BUILD=0
SKIP_APT=0
SKIP_HOST_CHECK=0
FORCE=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --work-dir) WORK_DIR="$2"; shift 2 ;;
    --models-dir) MODELS_DIR="$2"; shift 2 ;;
    --repo-dir) REPO_DIR="$2"; shift 2 ;;
    --env-file) ENV_FILE="$2"; shift 2 ;;
    --arch) ARCH="$2"; shift 2 ;;
    --port) BRIDGE_PORT="$2"; shift 2 ;;
    --skip-models) SKIP_MODELS=1; shift ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    --skip-apt) SKIP_APT=1; shift ;;
    --skip-host-check) SKIP_HOST_CHECK=1; shift ;;
    --force) FORCE=1; shift ;;
    *) echo "Unknown arg: $1" >&2; exit 1 ;;
  esac
done

log() { printf '\n=== %s ===\n' "$*"; }
warn() { printf 'WARN: %s\n' "$*" >&2; }

# ---------------------------------------------------------------- version lock
LOCK_FILE="${SCRIPT_DIR}/versions.lock"
LOCK_VALUE() {
  # Reads KEY=VALUE from versions.lock (last match wins; ignores comments).
  [[ -f "${LOCK_FILE}" ]] && grep -E "^$1=" "${LOCK_FILE}" | tail -1 | cut -d= -f2- || true
}
# Defaults keep older checkouts working when versions.lock is absent.
TORCH_VERSION="$(LOCK_VALUE TORCH_VERSION)"; TORCH_VERSION="${TORCH_VERSION:-2.8.0}"
TORCHVISION_VERSION="$(LOCK_VALUE TORCHVISION_VERSION)"; TORCHVISION_VERSION="${TORCHVISION_VERSION:-0.23.0}"
TORCH_INDEX_URL="$(LOCK_VALUE TORCH_INDEX_URL)"; TORCH_INDEX_URL="${TORCH_INDEX_URL:-https://download.pytorch.org/whl/cu128}"
FALLBACK_PIP_PACKAGES="$(LOCK_VALUE FALLBACK_PIP_PACKAGES)"; FALLBACK_PIP_PACKAGES="${FALLBACK_PIP_PACKAGES:-av aiohttp aiortc onnxruntime numpy yarl websockets huggingface_hub}"
MODEL_VIDU="$(LOCK_VALUE MODEL_VIDU)"; MODEL_VIDU="${MODEL_VIDU:-locraftapp/vidu-s3-avatar-mini-int4}"
MODEL_H3="$(LOCK_VALUE MODEL_H3)"; MODEL_H3="${MODEL_H3:-locraftapp/h3-realtime}"
HF_ENDPOINT_DEFAULT="$(LOCK_VALUE HF_ENDPOINT_DEFAULT)"; HF_ENDPOINT_DEFAULT="${HF_ENDPOINT_DEFAULT:-https://hf-mirror.com}"

STAMP_DIR="${WORK_DIR}/.provision"
stamp_matches() {
  # stamp_matches <file> <expected-content>: true when stamp exists and content matches (or --force).
  local file="$1" expected="$2"
  [[ "${FORCE}" == "0" ]] || return 1
  [[ -f "${file}" ]] || return 1
  [[ "$(cat "${file}")" == "${expected}" ]]
}
write_stamp() {
  mkdir -p "${STAMP_DIR}"
  printf '%s' "$2" > "$1"
}

# ---------------------------------------------------------------- 0. upstream pin
UPSTREAM_URL="$(grep -E '^REPO=' "${SCRIPT_DIR}/UPSTREAM_COMMIT" | cut -d= -f2-)"
UPSTREAM_SHA="$(grep -E '^COMMIT=' "${SCRIPT_DIR}/UPSTREAM_COMMIT" | cut -d= -f2-)"
if [[ -z "${UPSTREAM_SHA}" || "${UPSTREAM_SHA}" == "REPLACE_WITH_PINNED_SHA" ]]; then
  echo "UPSTREAM_COMMIT still holds the placeholder sha." >&2
  echo "Run: git ls-remote ${UPSTREAM_URL} HEAD" >&2
  echo "then put the resolved sha into ${SCRIPT_DIR}/UPSTREAM_COMMIT and re-run." >&2
  exit 1
fi

# ---------------------------------------------------------------- 1. host checks
log "[1/7] Host checks (GPU / CUDA 12.8 / toolchain)"
if [[ "${SKIP_HOST_CHECK}" == "1" ]]; then
  warn "host GPU checks skipped (--skip-host-check): container build mode; run verify_locavatar.py on a GPU host before serving"
elif ! command -v nvidia-smi >/dev/null 2>&1; then
  echo "nvidia-smi not found: LocAvatar only runs on Linux + NVIDIA CUDA." >&2
  echo "For Docker image builds pass --skip-host-check." >&2
  exit 1
else
  nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv,noheader || true
fi

if [[ "${SKIP_APT}" == "0" ]] && command -v apt-get >/dev/null 2>&1; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq \
    git curl ffmpeg build-essential ninja-build cmake python3-venv python3-pip \
    libsndfile1 ca-certificates >/dev/null || warn "apt install partially failed; verify packages manually"
fi

if ! command -v ffmpeg >/dev/null 2>&1; then warn "ffmpeg missing: RTMP tee and decoder paths will not work"; fi
if ! command -v cmake >/dev/null 2>&1; then warn "cmake missing: native engine build skipped"; fi
if ! command -v node >/dev/null 2>&1; then
  warn "node missing: upstream Web Demo (README says Node>=22) cannot be built"
elif [[ "$(node --version | sed 's/^v//' | cut -d. -f1)" -lt 22 ]]; then
  warn "node $(node --version) < 22: upgrade before building the Web Demo"
fi
if command -v nvcc >/dev/null 2>&1; then
  nvcc --version || true
else
  warn "nvcc not on PATH: install CUDA 12.8 toolkit (R570+ driver) for the native build"
fi

# ---------------------------------------------------------------- 2. clone + pin
log "[2/7] Cloning LocAvatar @ ${UPSTREAM_SHA:0:12}"
mkdir -p "${WORK_DIR}" "${MODELS_DIR}"
if [[ ! -d "${REPO_DIR}/.git" ]]; then
  git clone "${UPSTREAM_URL}" "${REPO_DIR}"
fi
git -C "${REPO_DIR}" fetch --all --tags --quiet || true
git -C "${REPO_DIR}" checkout --detach "${UPSTREAM_SHA}"
git -C "${REPO_DIR}" submodule update --init --recursive --quiet || true

# ---------------------------------------------------------------- 3. patches
log "[3/7] Applying Momo bridge patches"
for patch_file in \
  "${SCRIPT_DIR}/patches/0001-say.patch" \
  "${SCRIPT_DIR}/patches/0002-persona.patch" \
  "${SCRIPT_DIR}/patches/0003-session-auth.patch" \
  "${SCRIPT_DIR}/patches/0004-rtmp.patch" \
  "${SCRIPT_DIR}/patches/0005-runtime-hardening.patch"; do
  if [[ ! -f "${patch_file}" ]]; then
    echo "Missing patch: ${patch_file}" >&2
    exit 1
  fi
  if git -C "${REPO_DIR}" apply --reverse --check "${patch_file}" >/dev/null 2>&1; then
    echo "  already applied: $(basename "${patch_file}")"
  elif git -C "${REPO_DIR}" apply --check "${patch_file}" >/dev/null 2>&1; then
    git -C "${REPO_DIR}" apply "${patch_file}"
    echo "  applied: $(basename "${patch_file}")"
  else
    echo "Patch $(basename "${patch_file}") does not apply to ${UPSTREAM_SHA}." >&2
    echo "Upstream drifted: rebase the patch with 'git apply --reject' and regenerate." >&2
    exit 1
  fi
done
python3 -m py_compile "${REPO_DIR}/apps/web/server/vidu_live.py"

# ---------------------------------------------------------------- 4. python env
log "[4/7] Python environment (torch ${TORCH_VERSION} / torchvision ${TORCHVISION_VERSION}, cu128)"
VENV="${WORK_DIR}/venv"
if [[ ! -x "${VENV}/bin/python" ]]; then
  python3 -m venv "${VENV}"
fi
# shellcheck disable=SC1091
source "${VENV}/bin/activate"
VENV_STAMP="${STAMP_DIR}/venv.done"
VENV_SIG="${TORCH_VERSION}|${TORCHVISION_VERSION}|${UPSTREAM_SHA}"
if stamp_matches "${VENV_STAMP}" "${VENV_SIG}"; then
  echo "  already provisioned (venv stamp matches lock; use --force to reinstall)"
else
  python -m pip install --upgrade pip wheel >/dev/null
  python -m pip install "torch==${TORCH_VERSION}" "torchvision==${TORCHVISION_VERSION}" --index-url "${TORCH_INDEX_URL}"
  if [[ -f "${REPO_DIR}/apps/web/server/vidu_live_requirements.txt" ]]; then
    python -m pip install -r "${REPO_DIR}/apps/web/server/vidu_live_requirements.txt"
  elif [[ -f "${REPO_DIR}/requirements.txt" ]]; then
    python -m pip install -r "${REPO_DIR}/requirements.txt"
  else
    warn "No requirements.txt found in the pinned commit; installing the bridge runtime deps directly"
    # shellcheck disable=SC2086
    python -m pip install ${FALLBACK_PIP_PACKAGES}
  fi
  write_stamp "${VENV_STAMP}" "${VENV_SIG}"
fi
python - <<'PY'
import os, torch
print("torch", torch.__version__, "cuda", torch.version.cuda, "available", torch.cuda.is_available())
if not torch.cuda.is_available() and os.environ.get("LOCAVATAR_SKIP_GPU_CHECK", "0") != "1":
    raise SystemExit("torch cannot see the GPU: check driver >= R570 / CUDA 12.8 runtime")
PY

# ---------------------------------------------------------------- 5. native build
log "[5/7] Native engines (vidu_generate + h3_stream_daemon, sm_${ARCH})"
if [[ "${SKIP_BUILD}" == "0" ]]; then
  BUILD_STAMP="${STAMP_DIR}/build-${ARCH}.done"
  BUILD_SIG="${UPSTREAM_SHA}|${ARCH}"
  if stamp_matches "${BUILD_STAMP}" "${BUILD_SIG}" && [[ -x "${WORK_DIR}/build/bin/vidu_generate" || -x "${WORK_DIR}/build/bin/h3_stream_daemon" ]]; then
    echo "  already built (build stamp matches ${UPSTREAM_SHA:0:12} / sm_${ARCH}; use --force to rebuild)"
  else
    CMAKE_LISTS="${LOCAVATAR_NATIVE_DIR:-}"
    if [[ -z "${CMAKE_LISTS}" ]]; then
      CMAKE_LISTS="$(find "${REPO_DIR}" -maxdepth 4 -name CMakeLists.txt -print -quit 2>/dev/null || true)"
    else
      CMAKE_LISTS="${CMAKE_LISTS}/CMakeLists.txt"
    fi
    if [[ -z "${CMAKE_LISTS}" || ! -f "${CMAKE_LISTS}" ]]; then
      warn "No CMakeLists.txt found under ${REPO_DIR}; build the engines manually per docs/VIDU_S3.md of the pinned commit, then set LOCAVATAR_ENGINE."
    else
      NATIVE_DIR="$(dirname "${CMAKE_LISTS}")"
      BUILD_DIR="${WORK_DIR}/build"
      TORCH_ROOT="$(python -c 'import torch; from pathlib import Path; print(Path(torch.__file__).parent)')"
      CUDNN_ROOT="${TORCH_ROOT}/../nvidia/cudnn"
      cmake -S "${NATIVE_DIR}" -B "${BUILD_DIR}" -G Ninja \
        -DCMAKE_BUILD_TYPE=Release \
        -DCMAKE_CUDA_ARCHITECTURES="${ARCH}" \
        -DLOCAVATAR_BUILD_VIDU_S3=ON \
        -DLOCAVATAR_BUILD_H3=ON \
        -DLOCAVATAR_BUILD_TESTS=OFF \
        -DLOCAVATAR_LIBTORCH_ROOT="${TORCH_ROOT}" \
        -DLOCAVATAR_CUDNN_ROOT="${CUDNN_ROOT}"
      if cmake --build "${BUILD_DIR}" --parallel "$(nproc)" \
        --target vidu_generate h3_stream_daemon; then
        write_stamp "${BUILD_STAMP}" "${BUILD_SIG}"
      else
        warn "cmake --build failed; inspect ${BUILD_DIR} and the upstream README for target names"
      fi
    fi
  fi
else
  echo "  skipped (--skip-build)"
fi

# ---------------------------------------------------------------- 6. models
log "[6/7] Model bundles (HF_ENDPOINT=${HF_ENDPOINT:-${HF_ENDPOINT_DEFAULT}})"
export HF_ENDPOINT="${HF_ENDPOINT:-${HF_ENDPOINT_DEFAULT}}"
MODELS_STAMP="${STAMP_DIR}/models.done"
MODELS_SIG="${MODEL_VIDU}|${MODEL_H3}|arch=${ARCH}"
VIDU_MODEL_DIR="${MODELS_DIR}/vidu-s3-avatar-mini-int4"
H3_MODEL_DIR="${MODELS_DIR}/h3-realtime"
if [[ "${SKIP_MODELS}" == "0" ]] && [[ -d "${VIDU_MODEL_DIR}" ]] && stamp_matches "${MODELS_STAMP}" "${MODELS_SIG}"; then
  echo "  already downloaded (models stamp matches lock; use --force to re-download)"
elif [[ "${SKIP_MODELS}" == "0" ]] && { command -v hf >/dev/null 2>&1 || [[ -x "${VENV}/bin/hf" ]]; }; then
  HF_CLI="$(command -v hf || echo "${VENV}/bin/hf")"
  # The Vidu S3 bundle also carries the shared ASR/TTS/VAD weights under asr/, tts/ and vad/.
  if "${HF_CLI}" download "${MODEL_VIDU}" --local-dir "${VIDU_MODEL_DIR}"; then
    if [[ "${ARCH}" != "89" ]]; then
      "${HF_CLI}" download "${MODEL_H3}" \
        --local-dir "${H3_MODEL_DIR}" \
        --exclude "text_encoders/*int8_convrot*" || \
        warn "H3 download failed: check upstream docs before enabling --engine-type h3"
    else
      warn "sm_89 (RTX 4090): skip nvfp4 H3 weights and Vidu 480x2; use 288x2/384x2 only"
    fi
    write_stamp "${MODELS_STAMP}" "${MODELS_SIG}"
  else
    warn "Vidu S3 download failed"
  fi
else
  echo "  skipped (--skip-models or hf CLI missing)"
fi

# ---------------------------------------------------------------- 7. env file
log "[7/7] Writing ${ENV_FILE}"
mkdir -p "$(dirname "${ENV_FILE}")"
# Preserve operator-managed secrets when provision.sh is re-run.
existing_env() {
  if [[ -f "${ENV_FILE}" ]]; then
    grep -E "^$1=" "${ENV_FILE}" | tail -1 | cut -d= -f2- || true
  fi
}
BRIDGE_TOKEN_VALUE="${LOCAVATAR_BRIDGE_TOKEN:-$(existing_env LOCAVATAR_BRIDGE_TOKEN)}"
LLM_ENDPOINT_VALUE="${LOCAVATAR_LLM_ENDPOINT:-$(existing_env LOCAVATAR_LLM_ENDPOINT)}"
LLM_MODEL_VALUE="${LOCAVATAR_LLM_MODEL:-$(existing_env LOCAVATAR_LLM_MODEL)}"
LLM_API_KEY_VALUE="${LOCAVATAR_LLM_API_KEY:-$(existing_env LOCAVATAR_LLM_API_KEY)}"
cat > "${ENV_FILE}" <<EOF
# Generated by provision.sh on $(date -u +%Y-%m-%dT%H:%M:%SZ). Source before run_bridge.sh.
LOCAVATAR_REPO_DIR=${REPO_DIR}
LOCAVATAR_MODELS_DIR=${MODELS_DIR}
LOCAVATAR_WORK_DIR=${WORK_DIR}
LOCAVATAR_MODELS_BUNDLE=${MODELS_DIR}/vidu-s3-avatar-mini-int4
LOCAVATAR_H3_MODELS=${MODELS_DIR}/h3-realtime
LOCAVATAR_S3_ENGINE=${WORK_DIR}/build/bin/vidu_generate
LOCAVATAR_H3_ENGINE=${WORK_DIR}/build/bin/h3_stream_daemon
LOCAVATAR_IMAGE=${LOCAVATAR_IMAGE:-${WORK_DIR}/portrait.png}
LOCAVATAR_ENGINE_TYPE=${LOCAVATAR_ENGINE_TYPE:-vidu-s3}
LOCAVATAR_SIZE=${LOCAVATAR_SIZE:-}
LOCAVATAR_WEIGHT_CACHE=${LOCAVATAR_WEIGHT_CACHE:-${WORK_DIR}/weight-cache}
LOCAVATAR_HOST=127.0.0.1
LOCAVATAR_PORT=${BRIDGE_PORT}
LOCAVATAR_BRIDGE_TOKEN=${BRIDGE_TOKEN_VALUE}
LOCAVATAR_LLM_ENDPOINT=${LLM_ENDPOINT_VALUE}
LOCAVATAR_LLM_MODEL=${LLM_MODEL_VALUE}
LOCAVATAR_LLM_API_KEY=${LLM_API_KEY_VALUE}
EOF
chmod 600 "${ENV_FILE}"

cat <<EOF

Provision done.
  export LOCAVATAR_ENV_FILE=${ENV_FILE}
  bash ${SCRIPT_DIR}/run_bridge.sh            # binds 127.0.0.1:${BRIDGE_PORT} only
  python3 ${SCRIPT_DIR}/verify_locavatar.py --url http://127.0.0.1:${BRIDGE_PORT}

Next:
  * Save the cloud instance as a custom image (one per GPU arch: sm_120 / sm_89) with the model volume.
  * NEVER expose port ${BRIDGE_PORT} publicly: use SSH tunnelling (ssh -N -L 8894:127.0.0.1:8894) or Tailscale.
  * See docs/LOCAVATAR_GPU_GUIDE.md for the systemd unit, gateway env and Stage 0 gate.
EOF
