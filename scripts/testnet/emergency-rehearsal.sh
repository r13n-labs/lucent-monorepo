#!/usr/bin/env bash

# Reversible emergency mint-pause rehearsal against a reviewed testnet
# deployment. Optional --irreversible mode for disposable deployments only.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=common.sh
source "$SCRIPT_DIR/common.sh"

IRREVERSIBLE=0
for arg in "$@"; do
  case "$arg" in
    --irreversible) IRREVERSIBLE=1 ;;
    -h|--help)
      cat <<'EOF'
Usage: emergency-rehearsal.sh [--irreversible]

Reversible (default):
  LUCENT_CONFIRM_EMERGENCY_PAUSE=yes emergency-rehearsal.sh

Irreversible (disposable deployment only):
  LUCENT_CONFIRM_IRREVERSIBLE_SHUTDOWN=yes emergency-rehearsal.sh --irreversible
EOF
      exit 0
      ;;
    *)
      die "unrecognized argument: $arg (see --help)"
      ;;
  esac
done

require_common_tools
require_testnet
require_value ADMIN_SOURCE
[[ -f "$MANIFEST" ]] || die "manifest not found: $MANIFEST"
[[ "$(manifest_get '.schema_version')" =~ ^(10|11|12|13|14)$ ]] || die \
  "emergency rehearsal requires deployment schema 10, 11, 12, 13 or 14"
step_done branch_bootstrapped || die "the XLM branch is not bootstrapped"

ADMIN_ADDRESS="$(manifest_get '.accounts.admin')"
BRANCH_MANAGER="$(contract_address branch_manager)"
BORROWER_OPERATIONS="$(contract_address borrower_operations)"
TROVE_MANAGER="$(contract_address trove_manager)"
SORTED_TROVES="$(contract_address sorted_troves)"
PRICE_FEED="$(contract_address xlm_usd_test_oracle)"

UNIT=10000000
RATE_SCALE=100000000000000
MAXIMUM_UPFRONT_FEE=$((5 * UNIT))
CLOSE_HEADROOM=$((5 * UNIT))
COLLATERAL=$((1500 * UNIT))
BORROWED=$((100 * UNIT))
DUST_REPAY=$((UNIT / 10))
RATE=$((15 * RATE_SCALE / 100))

MINTING_PAUSED=false

minting_allowed() {
  view_contract "$BRANCH_MANAGER" minting_debt_allowed | jq -r '.'
}

restore_minting() {
  if [[ "$MINTING_PAUSED" == "true" ]]; then
    log "EXIT trap: unpausing minting after interrupted rehearsal"
    if invoke_as "$ADMIN_SOURCE" "$BRANCH_MANAGER" unpause_minting_debt \
      --authority "$ADMIN_ADDRESS" >/dev/null; then
      wait_for_ledger
      MINTING_PAUSED=false
    else
      log "WARNING: automatic unpause failed — admin must unpause manually"
    fi
  fi
}
trap restore_minting EXIT

require_cli_error() {
  local label="$1"
  local expected_re="$2"
  local out="$3"
  [[ -n "$out" ]] || die "$label: expected failure output was empty"
  if ! grep -qE "$expected_re" <<<"$out"; then
    die "$label: failed for wrong reason (expected /$expected_re/): $out"
  fi
}

if [[ "$IRREVERSIBLE" == "1" ]]; then
  [[ "${LUCENT_CONFIRM_IRREVERSIBLE_SHUTDOWN:-}" == "yes" ]] || die \
    "set LUCENT_CONFIRM_IRREVERSIBLE_SHUTDOWN=yes for disposable shutdown rehearsal"
  log "IRREVERSIBLE mode: this will shut down the branch permanently"
else
  [[ "${LUCENT_CONFIRM_EMERGENCY_PAUSE:-}" == "yes" ]] || die \
    "set LUCENT_CONFIRM_EMERGENCY_PAUSE=yes to run the reversible pause rehearsal"
fi

log "snapshot: minting_debt_allowed=$(minting_allowed)"
[[ "$(minting_allowed)" == "true" ]] || die \
  "rehearsal expects public minting to start allowed"

# Probe trove is required for economic assertions in both modes.
PROBE_SOURCE="${LUCENT_JOURNEY_A_SOURCE:-}"
[[ -n "$PROBE_SOURCE" ]] || die \
  "LUCENT_JOURNEY_A_SOURCE is required (probe trove for pause/shutdown assertions)"
PROBE_ADDRESS="$(resolve_address "$PROBE_SOURCE" "${LUCENT_JOURNEY_A_ADDRESS:-}")"

log "opening a short-lived probe trove for economic checks"
PREVIOUS_ID="$(view_contract "$SORTED_TROVES" tail | jq -r '.')"
REQUEST="$(jq -cn \
  --arg owner "$PROBE_ADDRESS" \
  --arg collateral "$COLLATERAL" \
  --arg borrowed "$BORROWED" \
  --arg rate "$RATE" \
  --arg maximum_fee "$MAXIMUM_UPFRONT_FEE" \
  --argjson previous_id "$PREVIOUS_ID" \
  '{
    owner:$owner,
    collateral_amount:$collateral,
    borrowed_amount:$borrowed,
    annual_interest_rate:$rate,
    maximum_upfront_fee:$maximum_fee,
    batch_manager:null,
    ordering_hint:{previous_id:$previous_id,next_id:null}
  }')"
OPENED="$(invoke_as "$PROBE_SOURCE" "$BORROWER_OPERATIONS" open_trove --request "$REQUEST")"
wait_for_ledger
PROBE_ID="$(printf '%s' "$OPENED" | jq -r '.id')"
log "probe trove id=$PROBE_ID"

log "admin pause_minting_debt"
invoke_as "$ADMIN_SOURCE" "$BRANCH_MANAGER" pause_minting_debt \
  --authority "$ADMIN_ADDRESS" >/dev/null
wait_for_ledger
MINTING_PAUSED=true
[[ "$(minting_allowed)" == "false" ]] || die "minting still allowed after pause"

log "probe: debt increase must fail with MintingDebtPaused (#13)"
ADJUST="$(jq -cn \
  --arg caller "$PROBE_ADDRESS" \
  --argjson trove_id "$PROBE_ID" \
  --arg debt_increase "$((10 * UNIT))" \
  --arg maximum_fee "$MAXIMUM_UPFRONT_FEE" \
  '{
    caller:$caller,
    trove_id:$trove_id,
    adjustment:{
      collateral_deposit:"0",
      collateral_withdrawal:"0",
      debt_increase:$debt_increase,
      debt_repayment:"0"
    },
    new_annual_rate:null,
    maximum_upfront_fee:$maximum_fee,
    ordering_hint:{previous_id:null,next_id:null}
  }')"
if OUT="$(invoke_as "$PROBE_SOURCE" "$BORROWER_OPERATIONS" adjust_trove --request "$ADJUST" 2>&1)"; then
  die "debt_increase succeeded while paused"
fi
require_cli_error "debt_increase while paused" '#13|MintingDebtPaused' "$OUT"

log "probe: dust repayment must succeed while paused"
ADJUST="$(jq -cn \
  --arg caller "$PROBE_ADDRESS" \
  --argjson trove_id "$PROBE_ID" \
  --arg debt_repayment "$DUST_REPAY" \
  '{
    caller:$caller,
    trove_id:$trove_id,
    adjustment:{
      collateral_deposit:"0",
      collateral_withdrawal:"0",
      debt_increase:"0",
      debt_repayment:$debt_repayment
    },
    new_annual_rate:null,
    maximum_upfront_fee:"0",
    ordering_hint:{previous_id:null,next_id:null}
  }')"
invoke_as "$PROBE_SOURCE" "$BORROWER_OPERATIONS" adjust_trove --request "$ADJUST" >/dev/null
wait_for_ledger

if [[ "$IRREVERSIBLE" == "1" ]]; then
  log "lowering mock oracle to force TCR below SCR"
  LOW_PRICE=1000000000
  invoke_as "$ADMIN_SOURCE" "$PRICE_FEED" set_price \
    --admin "$ADMIN_ADDRESS" --new-price "$LOW_PRICE" >/dev/null
  wait_for_ledger
  SHUTDOWN_AT="$(invoke_as "$ADMIN_SOURCE" "$BRANCH_MANAGER" shutdown | jq -r '.')"
  wait_for_ledger
  [[ "$SHUTDOWN_AT" != "0" && -n "$SHUTDOWN_AT" ]] || die "shutdown did not return a timestamp"
  log "shutdown_at=$SHUTDOWN_AT"
  # Pause flag is irrelevant after shutdown; clear trap so we do not try unpause.
  MINTING_PAUSED=false
  [[ "$(minting_allowed)" == "false" ]] || die "minting allowed after shutdown"

  log "open_trove must fail after shutdown (ProtocolShutdown #14)"
  PREVIOUS_ID="$(view_contract "$SORTED_TROVES" tail | jq -r '.')"
  REQUEST="$(jq -cn \
    --arg owner "$PROBE_ADDRESS" \
    --arg collateral "$COLLATERAL" \
    --arg borrowed "$BORROWED" \
    --arg rate "$((RATE + RATE_SCALE / 100))" \
    --arg maximum_fee "$MAXIMUM_UPFRONT_FEE" \
    --argjson previous_id "$PREVIOUS_ID" \
    '{
      owner:$owner,
      collateral_amount:$collateral,
      borrowed_amount:$borrowed,
      annual_interest_rate:$rate,
      maximum_upfront_fee:$maximum_fee,
      batch_manager:null,
      ordering_hint:{previous_id:$previous_id,next_id:null}
    }')"
  if OUT="$(invoke_as "$PROBE_SOURCE" "$BORROWER_OPERATIONS" open_trove --request "$REQUEST" 2>&1)"; then
    die "open_trove succeeded after shutdown"
  fi
  require_cli_error "open after shutdown" '#14|ProtocolShutdown' "$OUT"

  log "adjust (collateral deposit) must fail after shutdown"
  ADJUST="$(jq -cn \
    --arg caller "$PROBE_ADDRESS" \
    --argjson trove_id "$PROBE_ID" \
    --arg coll "$UNIT" \
    '{
      caller:$caller,
      trove_id:$trove_id,
      adjustment:{
        collateral_deposit:$coll,
        collateral_withdrawal:"0",
        debt_increase:"0",
        debt_repayment:"0"
      },
      new_annual_rate:null,
      maximum_upfront_fee:"0",
      ordering_hint:{previous_id:null,next_id:null}
    }')"
  if OUT="$(invoke_as "$PROBE_SOURCE" "$BORROWER_OPERATIONS" adjust_trove --request "$ADJUST" 2>&1)"; then
    die "adjust succeeded after shutdown"
  fi
  require_cli_error "adjust after shutdown" '#14|ProtocolShutdown' "$OUT"

  log "owner close of funded probe trove must still succeed after shutdown"
  DEBT="$(view_contract "$TROVE_MANAGER" latest_trove --trove-id "$PROBE_ID" | jq -r '.entire_debt')"
  MAX_DEBT=$((DEBT + CLOSE_HEADROOM))
  # Fund close if needed from remaining probe mint (may need external fund on shortfall).
  invoke_as "$PROBE_SOURCE" "$BORROWER_OPERATIONS" close_trove \
    --owner "$PROBE_ADDRESS" --trove-id "$PROBE_ID" --maximum-debt "$MAX_DEBT" >/dev/null
  wait_for_ledger
  STATUS="$(view_contract "$TROVE_MANAGER" trove --trove-id "$PROBE_ID" | jq -r '.status')"
  [[ "$STATUS" == "ClosedByOwner" ]] || die "probe trove status after shutdown close: $STATUS"

  log "irreversible rehearsal complete — archive this deployment; do not reuse"
  trap - EXIT
  exit 0
fi

log "admin unpause_minting_debt"
invoke_as "$ADMIN_SOURCE" "$BRANCH_MANAGER" unpause_minting_debt \
  --authority "$ADMIN_ADDRESS" >/dev/null
wait_for_ledger
MINTING_PAUSED=false
[[ "$(minting_allowed)" == "true" ]] || die "minting still paused after unpause"

log "closing probe trove"
DEBT="$(view_contract "$TROVE_MANAGER" latest_trove --trove-id "$PROBE_ID" | jq -r '.entire_debt')"
MAX_DEBT=$((DEBT + CLOSE_HEADROOM))
if ! invoke_as "$PROBE_SOURCE" "$BORROWER_OPERATIONS" close_trove \
  --owner "$PROBE_ADDRESS" --trove-id "$PROBE_ID" --maximum-debt "$MAX_DEBT" \
  >/dev/null 2>&1; then
  die "probe trove could not be closed after unpause (fund starUSD and re-run close manually)"
fi
wait_for_ledger

"$SCRIPT_DIR/verify.sh"
log "reversible emergency pause rehearsal passed"
