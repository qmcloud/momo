#!/usr/bin/env bash
set -euo pipefail

# Momo CompShare GPU Deployment Script
# Supports BOTH:
#   1) --mode 4090-community : Reuse existing SoulX-FlashHead community image on RTX 4090 (fast Lite 96 FPS)
#   2) --mode 5090-fresh     : Fresh CUDA 12.8 + PyTorch 2.7.1 + SageAttention on RTX 5090 (Pro/Lite)

MODE="5090-fresh"
MODEL_TYPE=""
PORT="8790"
WORK_DIR="/root/momo-gpu"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode) MODE="$2"; shift 2 ;;
    --model-type) MODEL_TYPE="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --work-dir) WORK_DIR="$2"; shift 2 ;;
    *) echo "Unknown arg: $1"; exit 1 ;;
  esac
done
if [[ -z "${MODEL_TYPE}" ]]; then
  if [[ "${MODE}" == "4090-community" ]]; then MODEL_TYPE="lite"; else MODEL_TYPE="pro"; fi
fi

echo "=== Momo CompShare Setup ==="
echo "Mode: ${MODE} | Model: ${MODEL_TYPE} | Port: ${PORT}"
nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv,noheader || true

# Enable CompShare academic mirror if present
if [[ -f /etc/network_turbo ]]; then
  # shellcheck disable=SC1091
  source /etc/network_turbo || true
fi
export HF_ENDPOINT="${HF_ENDPOINT:-https://hf-mirror.com}"

mkdir -p "${WORK_DIR}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ "${MODE}" == "4090-community" ]]; then
  echo "[1/3] Detecting existing SoulX-FlashHead installation in community image..."
  FOUND_REPO="${FLASHHEAD_REPO_DIR:-}"
  if [[ -z "${FOUND_REPO}" ]]; then
    INFERENCE="$(find /root /workspace /opt -maxdepth 6 -path '*/flash_head/inference.py' -print -quit 2>/dev/null || true)"
    if [[ -n "${INFERENCE}" ]]; then FOUND_REPO="${INFERENCE%/flash_head/inference.py}"; fi
  fi
  if [[ -z "${FOUND_REPO}" ]]; then
    echo "SoulX-FlashHead repo not found automatically; cloning into ${WORK_DIR}/SoulX-FlashHead"
    git clone https://github.com/Soul-AILab/SoulX-FlashHead.git "${WORK_DIR}/SoulX-FlashHead"
    FOUND_REPO="${WORK_DIR}/SoulX-FlashHead"
  fi
  echo "Found repo: ${FOUND_REPO}"
  CKPT="${FLASHHEAD_CKPT_DIR:-${FOUND_REPO}/models/SoulX-FlashHead-1_3B}"
  WAV2VEC="${FLASHHEAD_WAV2VEC_DIR:-${FOUND_REPO}/models/wav2vec2-base-960h}"
  if [[ ! -d "${CKPT}" || ! -d "${WAV2VEC}" ]]; then
    echo "Set FLASHHEAD_CKPT_DIR and FLASHHEAD_WAV2VEC_DIR to the installed model directories." >&2
    exit 1
  fi
  if [[ -x /usr/local/miniconda3/envs/py312/bin/python && "${FOUND_REPO}" == /root/wan ]]; then
    export PATH="/usr/local/miniconda3/envs/py312/bin:${PATH}"
  fi
  PYTHON="$(command -v python)"
  "${PYTHON}" -c 'import fastapi, uvicorn, websockets, numpy, PIL' || "${PYTHON}" -m pip install -r "${SCRIPT_DIR}/requirements.txt"
  echo "[3/3] Start the service inside the instance, then connect via SSH forwarding:"
  printf 'PATH=%q:$PATH %q %q --host 127.0.0.1 --port %q --model-type %q --repo-dir %q --ckpt-dir %q --wav2vec-dir %q\n' \
    "$(dirname "${PYTHON}")" "${PYTHON}" "${SCRIPT_DIR}/app.py" "${PORT}" "${MODEL_TYPE}" "${FOUND_REPO}" "${CKPT}" "${WAV2VEC}"
  exit 0
fi

# 5090-fresh path (CUDA 12.8 + PyTorch 2.7.1 + FlashAttention + SageAttention)
echo "[1/4] Preparing conda env 'flashhead' (Python 3.10 + PyTorch 2.7.1 cu128 for RTX 5090 Blackwell)..."
if command -v conda >/dev/null 2>&1; then
  eval "$(conda shell.bash hook)"
  if ! conda env list | grep -q "^flashhead "; then
    conda create -y -n flashhead python=3.10
  fi
  conda activate flashhead
fi

pip install --upgrade pip
pip install torch==2.7.1 torchvision==0.22.1 --index-url https://download.pytorch.org/whl/cu128
pip install ninja huggingface_hub

echo "[2/4] Cloning SoulX-FlashHead & installing FlashAttention / SageAttention..."
if [[ ! -d "${WORK_DIR}/SoulX-FlashHead" ]]; then
  git clone https://github.com/Soul-AILab/SoulX-FlashHead.git "${WORK_DIR}/SoulX-FlashHead"
fi
pip install -r "${WORK_DIR}/SoulX-FlashHead/requirements.txt"
pip install flash_attn==2.8.0.post2 --no-build-isolation || echo "WARN: flash_attn wheel build failed; verify CUDA 12.8 toolkit"
pip install sageattention==2.2.0 --no-build-isolation || echo "WARN: sageattention optional install skipped"
pip install -r "${SCRIPT_DIR}/requirements.txt"

echo "[3/4] Downloading SoulX-FlashHead & wav2vec2 weights via ${HF_ENDPOINT}..."
mkdir -p "${WORK_DIR}/checkpoints"
huggingface-cli download Soul-AILab/SoulX-FlashHead-1_3B --local-dir "${WORK_DIR}/checkpoints/SoulX-FlashHead-1_3B"
huggingface-cli download facebook/wav2vec2-base-960h --local-dir "${WORK_DIR}/checkpoints/wav2vec2-base-960h"

echo "[4/4] Ready! Start server with:"
echo "  export FLASHHEAD_REPO_DIR=${WORK_DIR}/SoulX-FlashHead"
echo "  export FLASHHEAD_CKPT_DIR=${WORK_DIR}/checkpoints/SoulX-FlashHead-1_3B"
echo "  export FLASHHEAD_WAV2VEC_DIR=${WORK_DIR}/checkpoints/wav2vec2-base-960h"
echo "  python ${SCRIPT_DIR}/app.py --host 0.0.0.0 --port ${PORT} --model-type ${MODEL_TYPE}"
