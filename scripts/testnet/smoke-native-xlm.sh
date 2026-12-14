#!/usr/bin/env bash

# Opens a real testnet trove with native XLM, then withdraws part of that
# collateral. This proves account -> contract and contract -> account native
# custody without WXLM or an XLM trustline. It intentionally leaves the test
# trove open for inspection.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=common.sh
source "$SCRIPT_DIR/common.sh"

require_common_tools
require_testnet
require_value ADMIN_SOURCE
require_value LUCENT_BORROWER_SOURCE
[[ -f "$MANIFEST" ]] || die "manifest not found: $MANIFEST"
step_done branch_activated || die "the XLM branch is not active"
step_done branch_bootstrapped || die "the XLM branch has not completed its admin bootstrap"
step_done native_xlm_smoke && die "the manifest already records a completed native-XLM smoke test"

BORROWER_SOURCE="$LUCENT_BORROWER_SOURCE"
BORROWER_ADDRESS="$(resolve_address "$BORROWER_SOURCE" "${LUCENT_BORROWER_ADDRESS:-}")"
require_account_address LUCENT_BORROWER_ADDRESS "$BORROWER_ADDRESS"
[[ "$BORROWER_ADDRESS" != "$(manifest_get '.accounts.star_usd_issuer')" ]] || die \
  "the starUSD issuer cannot be the smoke-test borrower"

"$SCRIPT_DIR/verify.sh"

STAR_USD_ASSET="$(manifest_get '.assets.star_usd.classic_asset')"
STAR_USD_SAC="$(manifest_get '.assets.star_usd.sac')"
XLM_SAC="$(manifest_get '.assets.native_xlm_sac')"
ACTIVE_POOL="$(contract_address active_pool)"
BORROWER_OPERATIONS="$(contract_address borrower_operations)"
TROVE_MANAGER="$(contract_address trove_manager)"
TROVE_NFT="$(contract_address trove_nft)"
BOOTSTRAP_TROVE_ID="$(manifest_get '.bootstrap.trove_id')"
BOOTSTRAP_ANNUAL_RATE="$(manifest_get '.bootstrap.annual_rate')"
BOOTSTRAP_COLLATERAL="$(manifest_get '.bootstrap.collateral_base_units')"

# 1,500 XLM collateral, 100 starUSD debt, 5% annual interest. The default mock
# price is $0.20/XLM, producing a large safety margin over the 150% system CCR.
COLLATERAL=15000000000
BORROWED=1000000000
WITHDRAWAL=1000000000
ANNUAL_RATE=5000000000000
MAXIMUM_UPFRONT_FEE=50000000
EXPECTED_TROVE_COLLATERAL=$((COLLATERAL - WITHDRAWAL))

ACTIVE_COUNT="$(view_contract "$TROVE_MANAGER" active_count | jq -r '.')"
[[ "$ACTIVE_COUNT" == "1" || "$ACTIVE_COUNT" == "2" ]] || die \
  "the custody smoke test found an unexpected active trove count: $ACTIVE_COUNT"

if ! trustline_exists "$BORROWER_ADDRESS" "$STAR_USD_ASSET"; then
  log "creating the borrower starUSD trustline"
  stellar tx new change-trust \
    --quiet \
    --no-cache \
    --network "$NETWORK" \
    --source-account "$BORROWER_SOURCE" \
    --line "$STAR_USD_ASSET" >/dev/null
fi
require_trustline "borrower starUSD" "$BORROWER_ADDRESS" "$STAR_USD_ASSET"

balance() {
  local sac="$1"
  local owner="$2"
  stellar contract invoke \
    --quiet --network "$NETWORK" --source-account "$BORROWER_SOURCE" \
    --no-cache \
    --id "$sac" --send=no -- balance --id "$owner" | jq -r '.'
}

PREVIOUS_ID=null
NEXT_ID=null
if (( ANNUAL_RATE >= BOOTSTRAP_ANNUAL_RATE )); then
  PREVIOUS_ID="$BOOTSTRAP_TROVE_ID"
else
  NEXT_ID="$BOOTSTRAP_TROVE_ID"
fi

OPEN_REQUEST="$(jq -cn \
  --arg owner "$BORROWER_ADDRESS" \
  --arg collateral "$COLLATERAL" \
  --arg borrowed "$BORROWED" \
  --arg rate "$ANNUAL_RATE" \
  --arg maximum_fee "$MAXIMUM_UPFRONT_FEE" \
  --argjson previous_id "$PREVIOUS_ID" \
  --argjson next_id "$NEXT_ID" \
  '{
    owner:$owner,
    collateral_amount:$collateral,
    borrowed_amount:$borrowed,
    annual_interest_rate:$rate,
    maximum_upfront_fee:$maximum_fee,
    batch_manager:null,
    ordering_hint:{previous_id:$previous_id,next_id:$next_id}
  }')"

TROVE_ID=2
if [[ "$ACTIVE_COUNT" == "1" ]]; then
  XLM_BEFORE="$(balance "$XLM_SAC" "$BORROWER_ADDRESS")"
  STAR_USD_BEFORE="$(balance "$STAR_USD_SAC" "$BORROWER_ADDRESS")"

  log "opening a native-XLM-backed trove"
  OPEN_RESULT="$(invoke_as "$BORROWER_SOURCE" "$BORROWER_OPERATIONS" open_trove \
    --request "$OPEN_REQUEST")"
  TROVE_ID="$(printf '%s' "$OPEN_RESULT" | jq -r '.id')"
  [[ "$TROVE_ID" == "2" ]] || die \
    "the smoke trove was expected to have id 2 (got $TROVE_ID)"

  XLM_AFTER_OPEN="$(balance "$XLM_SAC" "$BORROWER_ADDRESS")"
  STAR_USD_AFTER_OPEN="$(balance "$STAR_USD_SAC" "$BORROWER_ADDRESS")"
  [[ $((STAR_USD_AFTER_OPEN - STAR_USD_BEFORE)) -eq "$BORROWED" ]] || die \
    "borrower did not receive the exact requested starUSD amount"
  [[ $((XLM_BEFORE - XLM_AFTER_OPEN)) -ge "$COLLATERAL" ]] || die \
    "native XLM did not leave the borrower account as expected"
else
  log "recovering the existing unrecorded smoke trove"
fi

[[ "$(view_contract "$TROVE_NFT" owner_of --token-id "$TROVE_ID" | jq -r '.')" == "$BORROWER_ADDRESS" ]] || die \
  "Trove NFT ownership does not match the borrower"

LATEST="$(view_contract "$TROVE_MANAGER" latest_trove --trove-id "$TROVE_ID")"
TROVE="$(printf '%s' "$LATEST" | jq -c '.trove')"
TROVE_COLLATERAL="$(printf '%s' "$TROVE" | jq -r '.collateral')"
TROVE_DEBT="$(printf '%s' "$TROVE" | jq -r '.debt')"
TROVE_RATE="$(printf '%s' "$TROVE" | jq -r '.annual_interest_rate')"
TROVE_STATUS="$(printf '%s' "$TROVE" | jq -r '.status')"
[[ "$TROVE_RATE" -eq "$ANNUAL_RATE" ]] || die "smoke trove has an unexpected rate"
[[ "$TROVE_STATUS" == "Active" ]] || die "smoke trove is not active"
[[ "$TROVE_DEBT" -ge "$BORROWED" && \
   "$TROVE_DEBT" -le $((BORROWED + MAXIMUM_UPFRONT_FEE)) ]] || die \
  "smoke trove debt is outside the reviewed amount and fee ceiling"
[[ "$(balance "$STAR_USD_SAC" "$BORROWER_ADDRESS")" -ge "$BORROWED" ]] || die \
  "borrower does not retain the starUSD minted by the smoke opening"

ADJUST_REQUEST="$(jq -cn \
  --arg caller "$BORROWER_ADDRESS" \
  --argjson trove_id "$TROVE_ID" \
  --arg withdrawal "$WITHDRAWAL" \
  '{
    caller:$caller,
    trove_id:$trove_id,
    adjustment:{
      collateral_deposit:"0",
      collateral_withdrawal:$withdrawal,
      debt_increase:"0",
      debt_repayment:"0"
    },
    new_annual_rate:null,
    maximum_upfront_fee:"0",
    ordering_hint:{previous_id:null,next_id:null}
  }')"

if [[ "$TROVE_COLLATERAL" -eq "$COLLATERAL" ]]; then
  XLM_BEFORE_WITHDRAWAL="$(balance "$XLM_SAC" "$BORROWER_ADDRESS")"
  STAR_USD_BEFORE_WITHDRAWAL="$(balance "$STAR_USD_SAC" "$BORROWER_ADDRESS")"
  log "withdrawing 100 native XLM from ActivePool custody"
  invoke_as "$BORROWER_SOURCE" "$BORROWER_OPERATIONS" adjust_trove \
    --request "$ADJUST_REQUEST" >/dev/null
  XLM_AFTER_WITHDRAWAL="$(balance "$XLM_SAC" "$BORROWER_ADDRESS")"
  STAR_USD_AFTER_WITHDRAWAL="$(balance "$STAR_USD_SAC" "$BORROWER_ADDRESS")"
  [[ $((XLM_AFTER_WITHDRAWAL - XLM_BEFORE_WITHDRAWAL)) -ge 990000000 ]] || die \
    "native XLM withdrawal was not reflected in the borrower account"
  [[ "$STAR_USD_AFTER_WITHDRAWAL" -eq "$STAR_USD_BEFORE_WITHDRAWAL" ]] || die \
    "collateral-only adjustment unexpectedly changed starUSD balance"
elif [[ "$TROVE_COLLATERAL" -eq "$EXPECTED_TROVE_COLLATERAL" ]]; then
  log "recovering the already completed native-XLM withdrawal"
else
  die "smoke trove has unexpected collateral: $TROVE_COLLATERAL"
fi

TROVE_COLLATERAL="$(view_contract "$TROVE_MANAGER" latest_trove \
  --trove-id "$TROVE_ID" | jq -r '.trove.collateral')"
[[ "$TROVE_COLLATERAL" -eq "$EXPECTED_TROVE_COLLATERAL" ]] || die \
  "smoke trove collateral does not match the reviewed withdrawal"

EXPECTED_POOL_COLLATERAL=$((BOOTSTRAP_COLLATERAL + EXPECTED_TROVE_COLLATERAL))
ACCOUNTED_POOL_COLLATERAL="$(view_contract "$ACTIVE_POOL" accounted_collateral | jq -r '.')"
[[ "$ACCOUNTED_POOL_COLLATERAL" -eq "$EXPECTED_POOL_COLLATERAL" ]] || die \
  "ActivePool collateral accounting does not match the smoke trove"

manifest_update \
  --arg completed_at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  --arg borrower "$BORROWER_ADDRESS" \
  --argjson trove_id "$TROVE_ID" \
  --arg collateral "$EXPECTED_TROVE_COLLATERAL" \
  '.smoke = {
    completed_at: $completed_at,
    borrower: $borrower,
    trove_id: $trove_id,
    remaining_collateral_base_units: $collateral
  } | .steps.native_xlm_smoke = true'

log "native-XLM custody smoke test passed (trove $TROVE_ID remains open)"
