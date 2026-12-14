#!/usr/bin/env bash
# Wait until Horizon and Soroban RPC respond on the local Quickstart stack.
set -euo pipefail

HORIZON_URL="${E2E_HORIZON_URL:-http://localhost:8000}"
RPC_URL="${E2E_RPC_URL:-http://localhost:8000/soroban/rpc}"
TIMEOUT_SEC="${E2E_WAIT_TIMEOUT:-180}"

deadline=$((SECONDS + TIMEOUT_SEC))

echo "==> waiting for Horizon at $HORIZON_URL (timeout ${TIMEOUT_SEC}s)"
until curl -sf "$HORIZON_URL/" >/dev/null 2>&1; do
  if (( SECONDS >= deadline )); then
    echo "error: Horizon not ready within ${TIMEOUT_SEC}s" >&2
    exit 1
  fi
  sleep 2
done
echo "==> Horizon is up"

echo "==> waiting for Soroban RPC at $RPC_URL"
until curl -sf -X POST "$RPC_URL" \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' \
  | grep -q '"status"[[:space:]]*:[[:space:]]*"healthy"\|"result"'; do
  # Some RPC versions return different health shapes; accept HTTP 200 with body.
  if curl -sf -X POST "$RPC_URL" \
    -H 'Content-Type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' >/dev/null 2>&1; then
    break
  fi
  if (( SECONDS >= deadline )); then
    echo "error: Soroban RPC not ready within ${TIMEOUT_SEC}s" >&2
    exit 1
  fi
  sleep 2
done
echo "==> Soroban RPC is up"
