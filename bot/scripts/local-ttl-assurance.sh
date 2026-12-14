#!/usr/bin/env bash
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
# Resolve tsx from the bot package so this works from any working directory.
TSX_IMPORT="$(cd "$ROOT_DIR" && node --input-type=module -e 'process.stdout.write(import.meta.resolve("tsx"))')"
# Build the current checkout, including when the public repository has fresh Git history.
LUCENT_DIR="${LUCENT_REPO_PATH:-$ROOT_DIR/..}"
LOCAL_DIR="${E2E_LOCAL_DIR:-$LUCENT_DIR/e2e/.local}"
TTL_PORT="${TTL_ASSURANCE_PORT:-3102}"
ASSURANCE_PROFILE="${ASSURANCE_PROFILE:-testnet}"
ASSURANCE_TMP="$(mktemp -d)"
TTL_PID=""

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
  if [[ -n "$TTL_PID" ]]; then
    kill "$TTL_PID" >/dev/null 2>&1 || true
    wait "$TTL_PID" 2>/dev/null || true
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
"$LUCENT_DIR/e2e/scripts/bootstrap-local.sh"

node --import "$TSX_IMPORT" "$ROOT_DIR/scripts/prepare-ttl-local-deployment.ts" \
  --deployment "$LOCAL_DIR/deployment.json" \
  --manifest "$LOCAL_DIR/manifest.json" \
  --lucent-repo "$LUCENT_DIR" \
  --initial-ledger "$INITIAL_LEDGER" \
  --output "$ASSURANCE_TMP/deployment.json" >/dev/null

MAX_TTL="$(LUCENT_RPC_URL=http://127.0.0.1:8000/soroban/rpc \
  node --import "$TSX_IMPORT" "$ROOT_DIR/scripts/ttl-network-max.ts")"
if (( MAX_TTL < 1000 )); then
  printf 'local maximum TTL is unexpectedly low: %s\n' "$MAX_TTL" >&2
  exit 1
fi
TARGET=$((MAX_TTL - 1))
WARNING=$((MAX_TTL - 2))
RENEWAL=$((MAX_TTL - 3))
CRITICAL=$((MAX_TTL - 4))

# Run from the bot package so @stellar/stellar-sdk resolves regardless of the caller's directory.
KEEPER_KEYPAIR="$(cd "$ROOT_DIR" && node --input-type=module -e \
  "import {Keypair} from '@stellar/stellar-sdk'; const k=Keypair.random(); process.stdout.write(k.secret()+'\\n'+k.publicKey())")"
KEEPER_SECRET="${KEEPER_KEYPAIR%%$'\n'*}"
KEEPER_PUBLIC="${KEEPER_KEYPAIR#*$'\n'}"
unset KEEPER_KEYPAIR
curl -fsS "http://127.0.0.1:8000/friendbot?addr=$KEEPER_PUBLIC" >/dev/null

npm --prefix "$ROOT_DIR" run build
run_ttl_execution() {
  LUCENT_ENV=local \
  LUCENT_DEPLOYMENT_FILE="$ASSURANCE_TMP/deployment.json" \
  TTL_DATA_PATH="$ASSURANCE_TMP/ttl.sqlite" \
  TTL_EXECUTION_ENABLED=true \
  TTL_SUBMIT_ENABLED=true \
  TTL_SIGNER_PUBLIC_KEY="$KEEPER_PUBLIC" \
  TTL_KEEPER_SECRET="$KEEPER_SECRET" \
  TTL_TARGET_LEDGERS="$TARGET" \
  TTL_WARNING_LEDGERS="$WARNING" \
  TTL_RENEWAL_LEDGERS="$RENEWAL" \
  TTL_CRITICAL_LEDGERS="$CRITICAL" \
  TTL_EMERGENCY_LEDGERS=1 \
  TTL_MAX_KEYS_PER_TX=5 \
  TTL_MIN_SIGNER_BALANCE_STROOPS=0 \
  TTL_INCLUSION_FEE_PERCENTILE=off \
  TTL_LOG_LEVEL=silent \
  node "$ROOT_DIR/dist/entrypoints/ttl-one-shot.js" "$@"
}

set +e
run_ttl_execution \
  --attempt-id ttl-local-assurance \
  --assurance-crash-after ttl-network-accepted \
  >"$ASSURANCE_TMP/crashed-execution.json"
CRASH_STATUS=$?
set -e
if (( CRASH_STATUS != 137 )); then
  printf 'expected local assurance process exit 137 after SIGKILL, got %s\n' \
    "$CRASH_STATUS" >&2
  exit 1
fi

run_ttl_execution \
  --attempt-id ttl-local-assurance \
  >"$ASSURANCE_TMP/execution.json"

if ! jq -e '
    .mode == "executed" and
    ([.attempts[].targetIds[]] | unique | length) > 0 and
    (.attempts | length) > 1 and
    all(.attempts[]; .state == "Confirmed") and
    any(.attempts[]; .sendStartedAt != null and .submissionStatus == null) and
    any(.attempts[].targetIds[]; startswith("instance:") or startswith("code:")) and
    any(.attempts[].targetIds[]; startswith("persistent:xlm:"))
  ' "$ASSURANCE_TMP/execution.json" >/dev/null; then
  jq '{
    mode,
    initialCandidateCount,
    attemptCount: (.attempts | length),
    attemptStates: [.attempts[].state],
    recoveredAcceptedSend: any(.attempts[]; .sendStartedAt != null and .submissionStatus == null),
    hasStatic: any(.attempts[].targetIds[]; startswith("instance:") or startswith("code:")),
    hasPersistent: any(.attempts[].targetIds[]; startswith("persistent:xlm:"))
  }' "$ASSURANCE_TMP/execution.json" >&2
  exit 1
fi

SOAK_LEDGER="$(curl -fsS -X POST \
  -H 'content-type: application/json' \
  --data '{"jsonrpc":"2.0","id":1,"method":"getLatestLedger"}' \
  http://127.0.0.1:8000/soroban/rpc | jq -er '.result.sequence')"
SOAK_TARGET_LEDGER=$((SOAK_LEDGER + 4))
for _attempt in $(seq 1 30); do
  CURRENT_LEDGER="$(curl -fsS -X POST \
    -H 'content-type: application/json' \
    --data '{"jsonrpc":"2.0","id":1,"method":"getLatestLedger"}' \
    http://127.0.0.1:8000/soroban/rpc | jq -er '.result.sequence')"
  if (( CURRENT_LEDGER >= SOAK_TARGET_LEDGER )); then
    break
  fi
  sleep 1
done
if (( CURRENT_LEDGER < SOAK_TARGET_LEDGER )); then
  printf 'local ledger did not advance from %s to %s for the second cycle\n' \
    "$SOAK_LEDGER" "$SOAK_TARGET_LEDGER" >&2
  exit 1
fi

run_ttl_execution \
  --attempt-id ttl-local-assurance-cycle-2 \
  >"$ASSURANCE_TMP/execution-cycle-2.json"

if ! jq -e --argjson expected "$(jq '[.attempts[].targetIds[]] | unique | length' "$ASSURANCE_TMP/execution.json")" '
    .mode == "executed" and
    .initialCandidateCount == $expected and
    (.attempts | length) > 1 and
    all(.attempts[]; .state == "Confirmed") and
    any(.attempts[].targetIds[]; startswith("instance:") or startswith("code:")) and
    any(.attempts[].targetIds[]; startswith("persistent:xlm:"))
  ' "$ASSURANCE_TMP/execution-cycle-2.json" >/dev/null; then
  jq '{
    mode,
    initialCandidateCount,
    attemptCount: (.attempts | length),
    attemptStates: [.attempts[].state]
  }' "$ASSURANCE_TMP/execution-cycle-2.json" >&2
  exit 1
fi

node --import "$TSX_IMPORT" "$ROOT_DIR/src/entrypoints/ttl-database.ts" backup \
  --file "$ASSURANCE_TMP/ttl.sqlite" \
  --output "$ASSURANCE_TMP/ttl-backup.sqlite" >/dev/null
node --import "$TSX_IMPORT" "$ROOT_DIR/src/entrypoints/ttl-database.ts" restore \
  --file "$ASSURANCE_TMP/ttl-backup.sqlite" \
  --output "$ASSURANCE_TMP/ttl-restored.sqlite" >/dev/null

LUCENT_ENV=local \
LUCENT_DEPLOYMENT_FILE="$ASSURANCE_TMP/deployment.json" \
TTL_DATA_PATH="$ASSURANCE_TMP/ttl-restored.sqlite" \
TTL_EXECUTION_ENABLED=false \
TTL_SUBMIT_ENABLED=false \
TTL_TARGET_LEDGERS=2592000 \
TTL_WARNING_LEDGERS=259200 \
TTL_RENEWAL_LEDGERS=172800 \
TTL_CRITICAL_LEDGERS=86400 \
TTL_EMERGENCY_LEDGERS=43200 \
TTL_AUDIT_INTERVAL_MS=60000 \
TTL_PORT="$TTL_PORT" \
TTL_HOST=127.0.0.1 \
TTL_LOG_LEVEL=silent \
node "$ROOT_DIR/dist/entrypoints/ttl-main.js" >"$ASSURANCE_TMP/ttl.log" 2>&1 &
TTL_PID="$!"

for _attempt in $(seq 1 120); do
  if curl -fsS "http://127.0.0.1:$TTL_PORT/health/ready" >/dev/null 2>&1; then
    break
  fi
  if ! kill -0 "$TTL_PID" 2>/dev/null; then
    sed -n '1,240p' "$ASSURANCE_TMP/ttl.log" >&2
    exit 1
  fi
  sleep 1
done
curl -fsS "http://127.0.0.1:$TTL_PORT/health/ready" >/dev/null
curl -fsS "http://127.0.0.1:$TTL_PORT/v1/ttl/status" | \
  jq -e '.productionReady == true and .persistentCoverage == "complete"' >/dev/null

printf 'local TTL assurance passed with %s limits: 2 cycles, %s targets per cycle, %s confirmed batches\n' \
  "$ASSURANCE_PROFILE" \
  "$(jq -r '[.attempts[].targetIds[]] | unique | length' "$ASSURANCE_TMP/execution.json")" \
  "$(( $(jq -r '.attempts | length' "$ASSURANCE_TMP/execution.json") + $(jq -r '.attempts | length' "$ASSURANCE_TMP/execution-cycle-2.json") ))"
