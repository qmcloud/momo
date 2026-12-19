#!/usr/bin/env bash
set -euo pipefail

# Launch the patched LocAvatar bridge (apps/web/server/vidu_live.py) bound to 127.0.0.1.
# Designed for systemd (see docs/LOCAVATAR_GPU_GUIDE.md) and for manual Stage 0 runs.
#
# All settings come from environment variables (optionally sourced from LOCAVATAR_ENV_FILE):
#   LOCAVATAR_ENV_FILE        env file written by provision.sh (optional)
#   LOCAVATAR_REPO_DIR        locavatar checkout (default /data/locavatar/locavatar)
#   LOCAVATAR_PYTHON          python interpreter (default <work>/venv/bin/python or python3)
#   LOCAVATAR_ENGINE_TYPE     vidu-s3 (default) | h3
#   LOCAVATAR_MODELS_DIR      model root holding the Vidu S3 bundle (default /data/locavatar/models)
#   LOCAVATAR_MODELS_BUNDLE   Vidu S3 bundle dir (default <models>/vidu-s3-avatar-mini-int4)
#   LOCAVATAR_H3_MODELS       H3 bundle dir (default <models>/h3-realtime)
#   LOCAVATAR_S3_ENGINE       path to the vidu_generate binary (default <work>/build/bin/vidu_generate)
#   LOCAVATAR_H3_ENGINE       path to the h3_stream_daemon binary (default <work>/build/bin/h3_stream_daemon)
#   LOCAVATAR_IMAGE           default portrait image
#   LOCAVATAR_WORK_DIR        runtime work dir (portrait cache, voices)
#   LOCAVATAR_SIZE            288x2 | 384x2 | 480x2 (480x2 on RTX 5090 only)
#   LOCAVATAR_WEIGHT_CACHE    NVMe directory for preprocessed weights (~4.7s reload)
#   LOCAVATAR_HOST            bind host, must stay 127.0.0.1
#   LOCAVATAR_PORT            default 8894
#   LOCAVATAR_BRIDGE_TOKEN    shared secret enforced by patch 0003/0005 (Authorization: Bearer only)
#   LOCAVATAR_LLM_ENDPOINT / LOCAVATAR_LLM_MODEL / LOCAVATAR_LLM_API_KEY
#   LOCAVATAR_EXTRA_ARGS      extra CLI flags appended verbatim

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

ENV_FILE="${LOCAVATAR_ENV_FILE:-/data/locavatar/locavatar.env}"
if [[ -f "${ENV_FILE}" ]]; then
  # shellcheck disable=SC1090
  set -a; source "${ENV_FILE}"; set +a
fi

REPO_DIR="${LOCAVATAR_REPO_DIR:-/data/locavatar/locavatar}"
WORK_DIR="${LOCAVATAR_WORK_DIR:-/data/locavatar}"
MODELS_DIR="${LOCAVATAR_MODELS_DIR:-${WORK_DIR}/models}"
MODELS_BUNDLE="${LOCAVATAR_MODELS_BUNDLE:-${MODELS_DIR}/vidu-s3-avatar-mini-int4}"
H3_MODELS="${LOCAVATAR_H3_MODELS:-${MODELS_DIR}/h3-realtime}"
S3_ENGINE="${LOCAVATAR_S3_ENGINE:-${WORK_DIR}/build/bin/vidu_generate}"
H3_ENGINE="${LOCAVATAR_H3_ENGINE:-${WORK_DIR}/build/bin/h3_stream_daemon}"
ENGINE_TYPE="${LOCAVATAR_ENGINE_TYPE:-vidu-s3}"
if [[ "${ENGINE_TYPE}" == "h3" ]]; then ENGINE_BIN="${H3_ENGINE}"; else ENGINE_BIN="${S3_ENGINE}"; fi
PYTHON="${LOCAVATAR_PYTHON:-${WORK_DIR}/venv/bin/python}"
[[ -x "${PYTHON}" ]] || PYTHON="$(command -v python3)"

HOST="${LOCAVATAR_HOST:-127.0.0.1}"
PORT="${LOCAVATAR_PORT:-8894}"
if [[ "${HOST}" != "127.0.0.1" && "${HOST}" != "localhost" ]]; then
  echo "Refusing to bind ${HOST}: the LocAvatar bridge has no public-facing auth. Use 127.0.0.1." >&2
  exit 1
fi

if [[ ! -d "${MODELS_BUNDLE}" ]]; then
  echo "Vidu S3 model bundle not found at ${MODELS_BUNDLE} (run provision.sh or set LOCAVATAR_MODELS_BUNDLE)." >&2
fi
if [[ ! -x "${ENGINE_BIN}" ]]; then
  echo "WARN: engine binary ${ENGINE_BIN} is missing; set LOCAVATAR_S3_ENGINE / LOCAVATAR_H3_ENGINE after building." >&2
fi

ARGS=(
  --engine "${ENGINE_BIN}"
  --s3-engine "${S3_ENGINE}"
  --h3-engine "${H3_ENGINE}"
  --h3-models "${H3_MODELS}"
  --models "${MODELS_BUNDLE}"
  --asr "${LOCAVATAR_ASR:-${MODELS_BUNDLE}/asr/sensevoice-small-int8}"
  --moss "${LOCAVATAR_MOSS:-${MODELS_BUNDLE}/tts/moss-tts-nano-onnx}"
  --vad "${LOCAVATAR_VAD:-${MODELS_BUNDLE}/vad/silero_vad.onnx}"
  --image "${LOCAVATAR_IMAGE:-${WORK_DIR}/portrait.png}"
  --work "${WORK_DIR}/work"
  --engine-type "${ENGINE_TYPE}"
  --host "${HOST}"
  --port "${PORT}"
  --env "${LOCAVATAR_LLM_ENV:-${REPO_DIR}/.env}"
)

if [[ -n "${LOCAVATAR_SIZE:-}" ]]; then ARGS+=(--size "${LOCAVATAR_SIZE}"); fi
if [[ -n "${LOCAVATAR_WEIGHT_CACHE:-}" ]]; then
  mkdir -p "${LOCAVATAR_WEIGHT_CACHE}"
  ARGS+=(--weight-cache "${LOCAVATAR_WEIGHT_CACHE}")
elif command -v findmnt >/dev/null 2>&1 && findmnt -no FSTYPE /data 2>/dev/null | grep -qE 'ext4|xfs|nvme'; then
  mkdir -p "${WORK_DIR}/weight-cache"
  ARGS+=(--weight-cache "${WORK_DIR}/weight-cache")
fi
# Patch 0003/0005 read LOCAVATAR_BRIDGE_TOKEN from the environment; never pass secrets on argv.
if [[ -n "${LOCAVATAR_BRIDGE_TOKEN:-}" ]]; then
  export LOCAVATAR_BRIDGE_TOKEN
fi
# Written to the env file by hand; upstream load_dialogue() reads LOCAVATAR_LLM_* itself.
export HF_ENDPOINT="${HF_ENDPOINT:-https://hf-mirror.com}"

# shellcheck disable=SC2086
exec "${PYTHON}" "${REPO_DIR}/apps/web/server/vidu_live.py" "${ARGS[@]}" ${LOCAVATAR_EXTRA_ARGS:-}
