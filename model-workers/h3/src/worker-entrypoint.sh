#!/usr/bin/env bash
set -Eeuo pipefail

# One Replica is three explicit runtime stages:
#   1. prepare and verify weights;
#   2. serve the Model App (which may own a local ComfyUI process);
#   3. start the stable platform Worker Agent.
# The Agent is never started until the Model App is ready to accept work.
# H3_WEIGHT_DOWNLOAD_PROBE_ONLY=true runs only stage 1 and exits after verification.

bootstrap_pid=""
model_pid=""
agent_pid=""
probe_only="${H3_WEIGHT_DOWNLOAD_PROBE_ONLY:-false}"
probe_only="$(printf '%s' "${probe_only}" | tr '[:upper:]' '[:lower:]')"

log_event() {
  local event="$1"
  printf '{"component":"astra-h3-worker","event":"%s"}\n' "$event"
}

shutdown() {
  local status=$?
  trap - EXIT INT TERM
  if [[ -n "${bootstrap_pid}" ]] && kill -0 "${bootstrap_pid}" 2>/dev/null; then kill -TERM "${bootstrap_pid}" 2>/dev/null || true; fi
  if [[ -n "${agent_pid}" ]] && kill -0 "${agent_pid}" 2>/dev/null; then kill -TERM "${agent_pid}" 2>/dev/null || true; fi
  if [[ -n "${model_pid}" ]] && kill -0 "${model_pid}" 2>/dev/null; then kill -TERM "${model_pid}" 2>/dev/null || true; fi
  wait "${bootstrap_pid}" 2>/dev/null || true
  wait "${agent_pid}" 2>/dev/null || true
  wait "${model_pid}" 2>/dev/null || true
  exit "${status}"
}
trap shutdown EXIT INT TERM

case "${probe_only}" in
  true|false) ;;
  *)
    printf '%s\n' '{"component":"astra-h3-worker","status":"failed","error":"invalid_boolean_environment:H3_WEIGHT_DOWNLOAD_PROBE_ONLY"}' >&2
    exit 78
    ;;
esac

log_event "weights_preparing"
/opt/venv/bin/python3 /opt/astra/h3/asset_bootstrap.py &
bootstrap_pid=$!
wait "${bootstrap_pid}"
bootstrap_pid=""
log_event "weights_ready"

if [[ "${probe_only}" == "true" ]]; then
  log_event "weight_download_probe_complete"
  exit 0
fi

/opt/venv/bin/python3 /opt/astra/h3/model_app_launcher.py &
model_pid=$!

live_ready="false"
for _ in $(seq 1 "${ASTRA_BUNDLE_MODEL_WAIT_ATTEMPTS:-120}"); do
  if curl --fail --silent --show-error http://127.0.0.1:9000/health/live >/dev/null 2>&1; then
    live_ready="true"
    break
  fi
  if ! kill -0 "${model_pid}" 2>/dev/null; then
    wait "${model_pid}"
    exit 78
  fi
  sleep "${ASTRA_BUNDLE_MODEL_WAIT_SECONDS:-2}"
done

if [[ "${live_ready}" != "true" ]]; then
  printf '%s\n' '{"component":"astra-h3-worker","status":"failed","error":"model_app_live_timeout"}' >&2
  exit 78
fi

ready="false"
for _ in $(seq 1 "${ASTRA_BUNDLE_MODEL_READY_ATTEMPTS:-900}"); do
  if curl --fail --silent --show-error http://127.0.0.1:9000/health/ready >/dev/null 2>&1; then
    ready="true"
    break
  fi
  if ! kill -0 "${model_pid}" 2>/dev/null; then
    wait "${model_pid}"
    exit 78
  fi
  sleep "${ASTRA_BUNDLE_MODEL_READY_WAIT_SECONDS:-2}"
done

if [[ "${ready}" != "true" ]]; then
  printf '%s\n' '{"component":"astra-h3-worker","status":"failed","error":"model_app_ready_timeout"}' >&2
  exit 78
fi

log_event "model_app_ready"
/usr/local/bin/bun run /opt/astra/apps/worker-agent/src/main.ts &
agent_pid=$!
log_event "worker_agent_started"

wait -n "${model_pid}" "${agent_pid}"
