#!/usr/bin/env bash
set -euo pipefail

# Container entrypoint for the Momo LocAvatar bridge image.
# Sources the env file written by provision.sh (secrets preserved across re-runs),
# warns or downloads when the model volume is empty, then execs run_bridge.sh.

HOME_DIR="${LOCAVATAR_HOME:-/opt/momo/server/locavatar-server}"
ENV_FILE="${LOCAVATAR_ENV_FILE:-/data/locavatar/locavatar.env}"
if [[ -f "${ENV_FILE}" ]]; then
  # shellcheck disable=SC1090
  set -a; source "${ENV_FILE}"; set +a
else
  echo "[locavatar] WARN: env file ${ENV_FILE} not found; mount it or run provision.sh" >&2
fi

MODELS_DIR="${LOCAVATAR_MODELS_DIR:-/data/locavatar/models}"
if [[ ! -d "${MODELS_DIR}/vidu-s3-avatar-mini-int4" ]] || [[ ! -d "${MODELS_DIR}/h3-realtime" ]]; then
  if [[ "${LOCAVATAR_DOWNLOAD_MODELS:-0}" == "1" ]]; then
    echo "[locavatar] model bundle missing under ${MODELS_DIR}; downloading (LOCAVATAR_DOWNLOAD_MODELS=1)"
    bash "${HOME_DIR}/provision.sh" \
      --work-dir "${LOCAVATAR_WORK_DIR:-/data/locavatar}" \
      --models-dir "${MODELS_DIR}" \
      --arch "${LOCAVATAR_CUDA_ARCH:-120}" \
      --env-file "${ENV_FILE}" \
      --skip-host-check --skip-apt --skip-build
  else
    echo "[locavatar] WARN: model bundle not found under ${MODELS_DIR}; mount the NVMe model volume or set LOCAVATAR_DOWNLOAD_MODELS=1" >&2
  fi
fi

exec bash "${HOME_DIR}/run_bridge.sh"
