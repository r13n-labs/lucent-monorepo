#!/usr/bin/env bash

# Opens the first native-XLM trove as the Lucent admin while public minting
# is paused and verifies ownership. The release flow leaves borrowing paused;
# the legacy testnet flow also unpauses it.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=common.sh
source "$SCRIPT_DIR/common.sh"

require_common_tools
require_deployment_network
require_value ADMIN_SOURCE
[[ -f "$MANIFEST" ]] || die "manifest not found: $MANIFEST"
step_done branch_activated || die "the XLM branch is not active"
[[ "${LUCENT_CONFIRM_BRANCH_BOOTSTRAP:-}" == "yes" ]] || die \
  "review the bootstrap trove, then set LUCENT_CONFIRM_BRANCH_BOOTSTRAP=yes"

ADMIN_ADDRESS="$(manifest_get '.accounts.admin')"
SOURCE_ADDRESS="$(resolve_address "$ADMIN_SOURCE" "${LUCENT_ADMIN_ADDRESS:-}")"
[[ "$SOURCE_ADDRESS" == "$ADMIN_ADDRESS" ]] || die \
  "LUCENT_ADMIN_SOURCE does not match the manifest admin"

STAR_USD_ASSET="$(manifest_get '.assets.star_usd.classic_asset')"
STAR_USD_SAC="$(manifest_get '.assets.star_usd.sac')"
XLM_SAC="$(manifest_get '.assets.native_xlm_sac')"
BORROWER_OPERATIONS="$(contract_address borrower_operations)"
TROVE_MANAGER="$(contract_address trove_manager)"
TROVE_NFT="$(contract_address trove_nft)"
BRANCH_MANAGER="$(contract_address branch_manager)"

if [[ "${LUCENT_DEPLOYMENT_MODE:-testnet}" != "testnet" ]]; then
  require_bootstrap_inputs
  pin_bootstrap_plan
  step_done public_launch && die "already launched; bootstrap cannot be repeated"
  step_done public_launch_requested && die "launch has already been requested; use launch.sh to recover it"
fi

"$SCRIPT_DIR/verify.sh"

if ! step_done bootstrap_admin_trustline; then
  log "creating or refreshing the admin starUSD trustline"
  stellar tx new change-trust \
    --quiet \
    --no-cache \
    "${NETWORK_ARGS[@]}" \
    --source-account "$ADMIN_SOURCE" \
    --line "$STAR_USD_ASSET" >/dev/null
  require_trustline "admin starUSD" "$ADMIN_ADDRESS" "$STAR_USD_ASSET"
  mark_step bootstrap_admin_trustline
fi

balance() {
  local sac="$1"
  local owner="$2"
  stellar contract invoke \
    --quiet "${NETWORK_ARGS[@]}" --source-account "$ADMIN_SOURCE" \
    --no-cache \
    --id "$sac" --send=no -- balance --id "$owner" | jq -r '.'
}

# 5,000 XLM collateral and 100 starUSD debt at the default $0.20/XLM mock
# price gives the protocol-owned anchor a deliberately large safety margin.
COLLATERAL="${LUCENT_BOOTSTRAP_COLLATERAL:-50000000000}"
BORROWED="${LUCENT_BOOTSTRAP_BORROWED:-1000000000}"
ANNUAL_RATE="${LUCENT_BOOTSTRAP_ANNUAL_RATE:-5000000000000}"
MAXIMUM_UPFRONT_FEE="${LUCENT_BOOTSTRAP_MAXIMUM_UPFRONT_FEE:-50000000}"
MINIMUM_COLLATERAL_RATIO="${LUCENT_BOOTSTRAP_MINIMUM_COLLATERAL_RATIO:-500000000000000}"
EXPECTED_RECORDED_DEBT=""
TROVE_ID=1

for value in \
  "$COLLATERAL" "$BORROWED" "$ANNUAL_RATE" "$MAXIMUM_UPFRONT_FEE" \
  "$MINIMUM_COLLATERAL_RATIO"; do
  [[ "$value" =~ ^[0-9]+$ ]] || die "bootstrap parameters must be unsigned integers"
done
[[ "$COLLATERAL" -gt 0 && "$BORROWED" -gt 0 ]] || die \
  "bootstrap collateral and borrowed amount must be positive"
[[ "$MINIMUM_COLLATERAL_RATIO" -ge "$(manifest_get '.risk_parameters.critical_collateral_ratio')" ]] || die \
  "bootstrap minimum collateral ratio cannot be below the branch CCR"

# shellcheck source=scripts/testnet/bootstrap-state.sh
source "$SCRIPT_DIR/bootstrap-state.sh"

if ! step_done bootstrap_trove_opened; then
  ACTIVE_COUNT="$(view_contract "$TROVE_MANAGER" active_count | jq -r '.')"
  if [[ "$ACTIVE_COUNT" == "0" ]]; then
    if [[ "${LUCENT_DEPLOYMENT_MODE:-testnet}" != testnet ]]; then require_bootstrap_price_margin; fi
    XLM_BEFORE="$(balance "$XLM_SAC" "$ADMIN_ADDRESS")"
    STAR_USD_BEFORE="$(balance "$STAR_USD_SAC" "$ADMIN_ADDRESS")"
    OPEN_REQUEST="$(jq -cn \
      --arg owner "$ADMIN_ADDRESS" \
      --arg collateral "$COLLATERAL" \
      --arg borrowed "$BORROWED" \
      --arg rate "$ANNUAL_RATE" \
      --arg maximum_fee "$MAXIMUM_UPFRONT_FEE" \
      '{
        owner:$owner,
        collateral_amount:$collateral,
        borrowed_amount:$borrowed,
        annual_interest_rate:$rate,
        maximum_upfront_fee:$maximum_fee,
        batch_manager:null,
        ordering_hint:{previous_id:null,next_id:null}
      }')"

    log "opening the paused branch's admin-owned bootstrap trove"
    OPEN_RESULT="$(invoke_as "$ADMIN_SOURCE" "$BORROWER_OPERATIONS" open_trove \
      --request "$OPEN_REQUEST")"
    TROVE_ID="$(printf '%s' "$OPEN_RESULT" | jq -r '.id')"
    [[ "$TROVE_ID" == "1" ]] || die \
      "the bootstrap trove was expected to be the first trove (got $TROVE_ID)"

    XLM_AFTER="$(balance "$XLM_SAC" "$ADMIN_ADDRESS")"
    STAR_USD_AFTER="$(balance "$STAR_USD_SAC" "$ADMIN_ADDRESS")"
    [[ $((STAR_USD_AFTER - STAR_USD_BEFORE)) -eq "$BORROWED" ]] || die \
      "admin did not receive the exact bootstrap starUSD amount"
    [[ $((XLM_BEFORE - XLM_AFTER)) -ge "$COLLATERAL" ]] || die \
      "bootstrap native XLM did not enter ActivePool custody"
  elif [[ "$ACTIVE_COUNT" != "1" ]]; then
    die "paused branch has an unexpected active trove count: $ACTIVE_COUNT"
  fi

  verify_bootstrap_trove

  manifest_update \
    --arg opened_at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    --argjson trove_id "$TROVE_ID" \
    --arg owner "$ADMIN_ADDRESS" \
    --arg collateral "$(printf '%s' "$VERIFIED_TROVE" | jq -r '.collateral')" \
    --arg borrowed "$BORROWED" \
    --arg maximum_upfront_fee "$MAXIMUM_UPFRONT_FEE" \
    --arg recorded_debt "$VERIFIED_RECORDED_DEBT" \
    --arg entire_debt "$VERIFIED_ENTIRE_DEBT" \
    --arg annual_rate "$(printf '%s' "$VERIFIED_TROVE" | jq -r '.annual_interest_rate')" \
    --arg collateral_ratio "$VERIFIED_COLLATERAL_RATIO" \
    --arg minimum_collateral_ratio "$MINIMUM_COLLATERAL_RATIO" \
    '.bootstrap = {
      opened_at: $opened_at,
      trove_id: $trove_id,
      owner: $owner,
      collateral_base_units: $collateral,
      borrowed_base_units: $borrowed,
      maximum_upfront_fee_base_units: $maximum_upfront_fee,
      recorded_debt_base_units: $recorded_debt,
      verified_entire_debt_base_units: $entire_debt,
      annual_rate: $annual_rate,
      verified_collateral_ratio: $collateral_ratio,
      minimum_collateral_ratio: $minimum_collateral_ratio
    } | .steps.bootstrap_trove_opened = true'
fi

TROVE_ID="$(manifest_get '.bootstrap.trove_id')"

if ! step_done branch_bootstrapped; then
  # Re-read all durable trove state immediately before the bootstrap-complete
  # transition. Recovery fails closed if a different trove was opened or if
  # the reviewed bootstrap trove changed after being written to the manifest.
  COLLATERAL="$(manifest_get '.bootstrap.collateral_base_units')"
  BORROWED="$(manifest_get '.bootstrap.borrowed_base_units')"
  ANNUAL_RATE="$(manifest_get '.bootstrap.annual_rate')"
  MAXIMUM_UPFRONT_FEE="$(manifest_get '.bootstrap.maximum_upfront_fee_base_units')"
  MINIMUM_COLLATERAL_RATIO="$(manifest_get '.bootstrap.minimum_collateral_ratio')"
  EXPECTED_RECORDED_DEBT="$(manifest_get '.bootstrap.recorded_debt_base_units')"
  verify_bootstrap_trove
  if [[ "$(view_contract "$BRANCH_MANAGER" bootstrapping | jq -r '.')" == "true" ]]; then
    log "completing the one-time bootstrap state"
    invoke_as "$ADMIN_SOURCE" "$BRANCH_MANAGER" complete_bootstrap \
      --admin-address "$ADMIN_ADDRESS" >/dev/null
  fi
  if [[ "${LUCENT_DEPLOYMENT_MODE:-testnet}" == "testnet" && "$(view_contract "$BRANCH_MANAGER" minting_debt_allowed | jq -r '.')" == "false" ]]; then
    log "unpausing public debt minting after bootstrap verification"
    invoke_as "$ADMIN_SOURCE" "$BRANCH_MANAGER" unpause_minting_debt \
      --authority "$ADMIN_ADDRESS" >/dev/null
  fi
  mark_step branch_bootstrapped
fi

"$SCRIPT_DIR/verify.sh"
if [[ "${LUCENT_DEPLOYMENT_MODE:-testnet}" == "testnet" ]]; then
  log "native-XLM branch bootstrapped with admin trove $TROVE_ID and public minting enabled"
else
  log "bootstrap complete; public borrowing remains paused until launch.sh"
fi
