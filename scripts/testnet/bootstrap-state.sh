#!/usr/bin/env bash
# Shared live-state check for the initial trove. No transactions are submitted.
# Outputs named VERIFIED_* are consumed by the sourcing scripts.
# shellcheck disable=SC2034

verify_bootstrap_trove() {
  local latest trove actual_id actual_owner actual_status actual_collateral
  local actual_rate actual_batch recorded_debt maximum_recorded_debt entire_collateral
  local entire_debt collateral_ratio quote price

  latest="$(view_contract "$TROVE_MANAGER" latest_trove --trove-id "$TROVE_ID")"
  trove="$(printf '%s' "$latest" | jq -c '.trove')"
  actual_id="$(printf '%s' "$trove" | jq -r '.id')"
  actual_owner="$(view_contract "$TROVE_NFT" owner_of --token-id "$TROVE_ID" | jq -r '.')"
  actual_status="$(printf '%s' "$trove" | jq -r '.status')"
  actual_collateral="$(printf '%s' "$trove" | jq -r '.collateral')"
  actual_rate="$(printf '%s' "$trove" | jq -r '.annual_interest_rate')"
  actual_batch="$(printf '%s' "$trove" | jq -r 'if .batch_manager == null then "null" else .batch_manager end')"
  recorded_debt="$(printf '%s' "$trove" | jq -r '.debt')"
  entire_collateral="$(printf '%s' "$latest" | jq -r '.entire_collateral')"
  entire_debt="$(printf '%s' "$latest" | jq -r '.entire_debt')"
  quote="$(view_contract "$BRANCH_MANAGER" fetch_price)"
  [[ "$(printf '%s' "$quote" | jq -r .new_failure)" == false ]] || die "bootstrap oracle reported a failure"
  price="$(printf '%s' "$quote" | jq -er '.price.price')"
  # The anchor's safety margin belongs to this trove, not the branch average.
  # Both amounts use token precision; price and the result use rate precision.
  collateral_ratio="$(python3 - "$entire_collateral" "$entire_debt" "$price" <<'PY'
import sys
collateral, debt, price = map(int, sys.argv[1:])
if collateral <= 0 or debt <= 0 or price <= 0:
    sys.exit("bootstrap collateral, debt and price must be positive")
print(collateral * price // debt)
PY
  )"
  maximum_recorded_debt=$((BORROWED + MAXIMUM_UPFRONT_FEE))

  [[ "$actual_id" == "$TROVE_ID" ]] || die \
    "bootstrap trove id differs from the expected first trove"
  [[ "$actual_owner" == "$ADMIN_ADDRESS" ]] || die \
    "the first trove is not owned by the manifest admin"
  [[ "$actual_status" == "Active" ]] || die "the bootstrap trove is not active"
  [[ "$actual_collateral" -eq "$COLLATERAL" ]] || die \
    "bootstrap trove collateral differs from the reviewed amount"
  [[ "$entire_collateral" -eq "$COLLATERAL" ]] || die \
    "bootstrap trove has an unexpected collateral gain or withdrawal"
  [[ "$actual_rate" -eq "$ANNUAL_RATE" ]] || die \
    "bootstrap trove annual rate differs from the reviewed rate"
  [[ "$actual_batch" == "null" ]] || die "bootstrap trove unexpectedly belongs to a batch"
  [[ "$recorded_debt" -ge "$BORROWED" && "$recorded_debt" -le "$maximum_recorded_debt" ]] || die \
    "bootstrap trove debt is outside the reviewed borrowed amount and fee ceiling"
  if [[ -n "$EXPECTED_RECORDED_DEBT" && "$recorded_debt" -ne "$EXPECTED_RECORDED_DEBT" ]]; then
    die "bootstrap trove recorded debt changed after manifest verification"
  fi
  [[ "$entire_debt" -ge "$recorded_debt" ]] || die \
    "bootstrap trove entire debt is below its recorded debt"
  [[ "$collateral_ratio" -ge "$MINIMUM_COLLATERAL_RATIO" ]] || die \
    "bootstrap trove does not meet the reviewed safety margin"

  VERIFIED_TROVE="$trove"
  VERIFIED_RECORDED_DEBT="$recorded_debt"
  VERIFIED_ENTIRE_DEBT="$entire_debt"
  VERIFIED_COLLATERAL_RATIO="$collateral_ratio"
}
