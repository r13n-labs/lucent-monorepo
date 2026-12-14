#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
# Resolve tsx from the bot package so this works from any working directory.
TSX_IMPORT="$(cd "$ROOT_DIR" && node --input-type=module -e 'process.stdout.write(import.meta.resolve("tsx"))')"
# Build the current checkout, including when the public repository has fresh Git history.
LUCENT_DIR="${LUCENT_REPO_PATH:-$ROOT_DIR/..}"
LOCAL_DIR="${E2E_LOCAL_DIR:-$LUCENT_DIR/e2e/.local}"
BOT_PORT="${BOT_PORT:-3100}"
ASSURANCE_PROFILE="${ASSURANCE_PROFILE:-testnet}"
ASSURANCE_TMP="$(mktemp -d)"
BOT_PID=""

if docker compose version >/dev/null 2>&1; then
  COMPOSE=(docker compose)
elif docker-compose --version >/dev/null 2>&1; then
  COMPOSE=(docker-compose)
else
  printf 'Docker Compose is required\n' >&2
  exit 1
fi

compose_files=(-f "$LUCENT_DIR/e2e/docker-compose.yml")
if [[ "$ASSURANCE_PROFILE" == "testnet" ]]; then
  compose_files+=(-f "$ROOT_DIR/deploy/quickstart.testnet-limits.override.yml")
elif [[ "$ASSURANCE_PROFILE" != "unlimited" ]]; then
  printf 'ASSURANCE_PROFILE must be testnet or unlimited\n' >&2
  exit 1
fi

cleanup() {
  local status=$?
  if (( status != 0 )) && [[ -f "$ASSURANCE_TMP/bot.log" ]]; then
    printf 'local assurance failed; last bot log entries:\n' >&2
    tail -n 240 "$ASSURANCE_TMP/bot.log" >&2
  fi
  if [[ -n "$BOT_PID" ]]; then
    kill "$BOT_PID" >/dev/null 2>&1 || true
    wait "$BOT_PID" 2>/dev/null || true
  fi
  if [[ "${ASSURANCE_KEEP_QUICKSTART:-false}" != "true" ]]; then
    "${COMPOSE[@]}" "${compose_files[@]}" down -v >/dev/null 2>&1 || true
  fi
  rm -rf "$ASSURANCE_TMP"
}
trap cleanup EXIT INT TERM

"${COMPOSE[@]}" "${compose_files[@]}" up -d
E2E_WAIT_TIMEOUT="${E2E_WAIT_TIMEOUT:-300}" "$LUCENT_DIR/e2e/scripts/wait-for-rpc.sh"
INITIAL_LEDGER=""
for _attempt in $(seq 1 60); do
  INITIAL_LEDGER="$(curl -fsS -X POST \
    -H 'content-type: application/json' \
    --data '{"jsonrpc":"2.0","id":1,"method":"getLatestLedger"}' \
    http://127.0.0.1:8000/soroban/rpc | jq -er '.result.sequence' 2>/dev/null || true)"
  if [[ "$INITIAL_LEDGER" =~ ^[1-9][0-9]*$ ]]; then
    break
  fi
  sleep 1
done
if [[ ! "$INITIAL_LEDGER" =~ ^[1-9][0-9]*$ ]]; then
  printf 'failed to capture the pre-bootstrap ledger origin\n' >&2
  exit 1
fi
if [[ "${ASSURANCE_SKIP_BOOTSTRAP:-false}" != "true" ]]; then
  "$LUCENT_DIR/e2e/scripts/bootstrap-local.sh"
fi

node --import "$TSX_IMPORT" "$ROOT_DIR/scripts/prepare-ttl-local-deployment.ts" \
  --deployment "$LOCAL_DIR/deployment.json" \
  --manifest "$LOCAL_DIR/manifest.json" \
  --lucent-repo "$LUCENT_DIR" \
  --initial-ledger "$INITIAL_LEDGER" \
  --output "$ASSURANCE_TMP/deployment.json" >/dev/null

VIEWER_PUBLIC_KEY="$(tr -d '\r\n' < "$LOCAL_DIR/keys/admin.public")"
npm --prefix "$ROOT_DIR" run build
LUCENT_ENV=local \
LUCENT_DEPLOYMENT_FILE="$ASSURANCE_TMP/deployment.json" \
VIEWER_PUBLIC_KEY="$VIEWER_PUBLIC_KEY" \
EXECUTION_ENABLED=false \
DATA_PATH="$ASSURANCE_TMP/state.sqlite" \
PORT="$BOT_PORT" \
POLL_INTERVAL_MS=1000 \
RECONCILE_INTERVAL_MS=10000 \
node "$ROOT_DIR/dist/entrypoints/liquidation-main.js" >"$ASSURANCE_TMP/bot.log" 2>&1 &
BOT_PID="$!"

for _attempt in $(seq 1 120); do
  if curl -fsS "http://127.0.0.1:$BOT_PORT/health/ready" >/dev/null 2>&1; then
    break
  fi
  if ! kill -0 "$BOT_PID" 2>/dev/null; then
    sed -n '1,240p' "$ASSURANCE_TMP/bot.log" >&2
    exit 1
  fi
  sleep 1
done
curl -fsS "http://127.0.0.1:$BOT_PORT/health/ready" >/dev/null

SMOKE_BASE_URL="http://127.0.0.1:$BOT_PORT" \
SOAK_DURATION_SECONDS="${SOAK_DURATION_SECONDS:-25}" \
SOAK_INTERVAL_SECONDS=2 \
SOAK_MIN_RECONCILIATIONS=2 \
SOAK_READY_TIMEOUT_SECONDS="${SOAK_READY_TIMEOUT_SECONDS:-30}" \
node --import "$TSX_IMPORT" "$ROOT_DIR/scripts/testnet-soak.ts"

printf 'local assurance passed with %s resource limits\n' "$ASSURANCE_PROFILE"
