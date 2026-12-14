#!/usr/bin/env bash

# Runs the reversible public-testnet core journey matrix against the canonical
# schema-10, schema-11 or schema-12 deployment. It leaves the bootstrap and custody-smoke troves open,
# cleans up every active trove it creates, and never exercises irreversible
# shutdown or the terminal-price-feed-failure path.
#
# Coverage:
#   lifecycle open/adjust/close, non-owner auth, mint-pause policy,
#   TroveNFT transfer ownership flip, interest-delegate set/remove,
#   Stability Pool provide/offset/gain/withdraw, redistribution liquidation,
#   surplus claim, and one-iteration normal redemption.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=common.sh
source "$SCRIPT_DIR/common.sh"

require_common_tools
require_testnet
require_value ADMIN_SOURCE
require_value LUCENT_JOURNEY_A_SOURCE
require_value LUCENT_JOURNEY_B_SOURCE
require_value LUCENT_JOURNEY_C_SOURCE
[[ -f "$MANIFEST" ]] || die "manifest not found: $MANIFEST"
[[ "$(manifest_get '.schema_version')" =~ ^(10|11|12|13|14)$ ]] || die \
  "the public journey suite requires deployment schema 10, 11, 12, 13 or 14"
step_done branch_bootstrapped || die "the XLM branch is not bootstrapped"
step_done native_xlm_smoke || die "run smoke-native-xlm.sh before the journey suite"

if step_done public_testnet_journeys; then
  "$SCRIPT_DIR/verify.sh"
  log "public testnet journey suite is already recorded as complete"
  exit 0
fi

JOURNEY_A_SOURCE="$LUCENT_JOURNEY_A_SOURCE"
JOURNEY_B_SOURCE="$LUCENT_JOURNEY_B_SOURCE"
JOURNEY_C_SOURCE="$LUCENT_JOURNEY_C_SOURCE"
JOURNEY_A="$(resolve_address "$JOURNEY_A_SOURCE" "${LUCENT_JOURNEY_A_ADDRESS:-}")"
JOURNEY_B="$(resolve_address "$JOURNEY_B_SOURCE" "${LUCENT_JOURNEY_B_ADDRESS:-}")"
JOURNEY_C="$(resolve_address "$JOURNEY_C_SOURCE" "${LUCENT_JOURNEY_C_ADDRESS:-}")"
require_account_address LUCENT_JOURNEY_A_ADDRESS "$JOURNEY_A"
require_account_address LUCENT_JOURNEY_B_ADDRESS "$JOURNEY_B"
require_account_address LUCENT_JOURNEY_C_ADDRESS "$JOURNEY_C"
[[ "$JOURNEY_A" != "$JOURNEY_B" && "$JOURNEY_A" != "$JOURNEY_C" && \
   "$JOURNEY_B" != "$JOURNEY_C" ]] || die "journey identities must be distinct"
for address in "$JOURNEY_A" "$JOURNEY_B" "$JOURNEY_C"; do
  [[ "$address" != "$(manifest_get '.accounts.admin')" ]] || die \
    "journey identities must differ from the protocol admin"
  [[ "$address" != "$(manifest_get '.accounts.star_usd_issuer')" ]] || die \
    "journey identities must differ from the locked starUSD issuer"
done

ADMIN_ADDRESS="$(manifest_get '.accounts.admin')"
STAR_USD_ASSET="$(manifest_get '.assets.star_usd.classic_asset')"
STAR_USD_SAC="$(manifest_get '.assets.star_usd.sac')"
XLM_SAC="$(manifest_get '.assets.native_xlm_sac')"
REGISTRY="$(contract_address collateral_registry)"
PRICE_FEED="$(contract_address xlm_usd_test_oracle)"
DEFAULT_POOL="$(contract_address default_pool)"
COLL_SURPLUS_POOL="$(contract_address coll_surplus_pool)"
STABILITY_POOL="$(contract_address stability_pool)"
TROVE_MANAGER="$(contract_address trove_manager)"
SORTED_TROVES="$(contract_address sorted_troves)"
BORROWER_OPERATIONS="$(contract_address borrower_operations)"
BRANCH_MANAGER="$(contract_address branch_manager)"
TROVE_NFT="$(contract_address trove_nft)"

UNIT=10000000
RATE_SCALE=100000000000000
ORIGINAL_PRICE="$(manifest_get '.price_feed.initial_price')"
LIQUIDATION_PRICE=15000000000000
MAXIMUM_UPFRONT_FEE=$((5 * UNIT))
CLOSE_HEADROOM=$((5 * UNIT))
PROVIDER_COLLATERAL=$((3000 * UNIT))
PROVIDER_BORROWED=$((300 * UNIT))
LIFECYCLE_COLLATERAL=$((1500 * UNIT))
LIFECYCLE_BORROWED=$((100 * UNIT))
TARGET_COLLATERAL=$((730 * UNIT))
TARGET_BORROWED=$((100 * UNIT))
REDEMPTION_COLLATERAL=$((1000 * UNIT))
REDEMPTION_BORROWED=$((100 * UNIT))
SP_DEPOSIT=$((150 * UNIT))
REDEMPTION_AMOUNT=$((20 * UNIT))
# Dust repay while paused: stay above minimum_debt (100 starUSD + fee).
PAUSE_DUST_REPAY=$((UNIT / 10))
PROVIDER_RATE=$((8 * RATE_SCALE / 100))
LIFECYCLE_RATE=$((9 * RATE_SCALE / 100))
TARGET_RATE=$((10 * RATE_SCALE / 100))
REDEMPTION_RATE=$((1 * RATE_SCALE / 100))
PAUSE_RATE=$((11 * RATE_SCALE / 100))
NFT_RATE=$((12 * RATE_SCALE / 100))
DELEGATE_RATE=$((13 * RATE_SCALE / 100))
MIN_ANNUAL_RATE=$((1 * RATE_SCALE / 100))
MAX_ANNUAL_RATE=$((50 * RATE_SCALE / 100))
MIN_RATE_CHANGE_PERIOD=60

balance() {
  local sac="$1"
  local owner="$2"
  view_contract "$sac" balance --id "$owner" | jq -r '.'
}

latest_trove() {
  view_contract "$TROVE_MANAGER" latest_trove --trove-id "$1"
}

trove_status() {
  view_contract "$TROVE_MANAGER" trove --trove-id "$1" | jq -r '.status'
}

nft_owner() {
  view_contract "$TROVE_NFT" owner_of --token-id "$1" | jq -r '.'
}

minting_debt_allowed() {
  view_contract "$BRANCH_MANAGER" minting_debt_allowed | jq -r '.'
}

journey_done() {
  [[ "$(manifest_get ".journeys.public_testnet.steps.$1")" == "true" ]]
}

journey_mark() {
  manifest_update --arg step "$1" \
    '.journeys.public_testnet.steps[$step] = true'
}

record_trove() {
  local name="$1"
  local id="$2"
  manifest_update --arg name "$name" --argjson id "$id" \
    '.journeys.public_testnet.troves[$name] = $id'
}

record_result() {
  local name="$1"
  local value="$2"
  manifest_update --arg name "$name" --argjson value "$value" \
    '.journeys.public_testnet.results[$name] = $value'
}

require_positive() {
  local label="$1"
  local value="$2"
  (( value > 0 )) || die "$label must be positive (got $value)"
}

require_zero() {
  local label="$1"
  local value="$2"
  (( value == 0 )) || die "$label must be zero (got $value)"
}

wait_for_ledger() {
  sleep "${LUCENT_JOURNEY_LEDGER_WAIT_SECONDS:-6}"
}

ensure_trustline() {
  local label="$1"
  local source="$2"
  local address="$3"
  if ! trustline_exists "$address" "$STAR_USD_ASSET"; then
    log "creating $label starUSD trustline"
    stellar tx new change-trust \
      --quiet \
      --no-cache \
      --network "$NETWORK" \
      --source-account "$source" \
      --line "$STAR_USD_ASSET" >/dev/null
    wait_for_ledger
  fi
  require_trustline "$label starUSD" "$address" "$STAR_USD_ASSET"
}

transfer_star_usd() {
  local source="$1"
  local from="$2"
  local to="$3"
  local amount="$4"
  (( amount > 0 )) || return 0
  local available
  available="$(balance "$STAR_USD_SAC" "$from")"
  (( available >= amount )) || die \
    "starUSD transfer source has $available but needs $amount"
  invoke_as "$source" "$STAR_USD_SAC" transfer \
    --from "$from" --to "$to" --amount "$amount" >/dev/null
  wait_for_ledger
}

fund_to() {
  local source="$1"
  local from="$2"
  local to="$3"
  local required="$4"
  local current shortfall
  current="$(balance "$STAR_USD_SAC" "$to")"
  if (( current < required )); then
    shortfall=$((required - current))
    transfer_star_usd "$source" "$from" "$to" "$shortfall"
  fi
}

open_trove() {
  local source="$1"
  local owner="$2"
  local collateral="$3"
  local borrowed="$4"
  local rate="$5"
  local previous_id="$6"
  local next_id="$7"
  local request
  request="$(jq -cn \
    --arg owner "$owner" \
    --arg collateral "$collateral" \
    --arg borrowed "$borrowed" \
    --arg rate "$rate" \
    --arg maximum_fee "$MAXIMUM_UPFRONT_FEE" \
    --argjson previous_id "$previous_id" \
    --argjson next_id "$next_id" \
    '{
      owner:$owner,
      collateral_amount:$collateral,
      borrowed_amount:$borrowed,
      annual_interest_rate:$rate,
      maximum_upfront_fee:$maximum_fee,
      batch_manager:null,
      ordering_hint:{previous_id:$previous_id,next_id:$next_id}
    }')"
  local result
  result="$(invoke_as "$source" "$BORROWER_OPERATIONS" open_trove --request "$request")"
  wait_for_ledger
  printf '%s\n' "$result"
}

adjust_trove() {
  local source="$1"
  local caller="$2"
  local trove_id="$3"
  local collateral_deposit="$4"
  local collateral_withdrawal="$5"
  local debt_increase="$6"
  local debt_repayment="$7"
  local maximum_fee="$8"
  local request
  request="$(jq -cn \
    --arg caller "$caller" \
    --argjson trove_id "$trove_id" \
    --arg collateral_deposit "$collateral_deposit" \
    --arg collateral_withdrawal "$collateral_withdrawal" \
    --arg debt_increase "$debt_increase" \
    --arg debt_repayment "$debt_repayment" \
    --arg maximum_fee "$maximum_fee" \
    '{
      caller:$caller,
      trove_id:$trove_id,
      adjustment:{
        collateral_deposit:$collateral_deposit,
        collateral_withdrawal:$collateral_withdrawal,
        debt_increase:$debt_increase,
        debt_repayment:$debt_repayment
      },
      new_annual_rate:null,
      maximum_upfront_fee:$maximum_fee,
      ordering_hint:{previous_id:null,next_id:null}
    }')"
  invoke_as "$source" "$BORROWER_OPERATIONS" adjust_trove --request "$request"
  wait_for_ledger
}

close_trove() {
  local source="$1"
  local owner="$2"
  local trove_id="$3"
  local maximum_debt="$4"
  invoke_as "$source" "$BORROWER_OPERATIONS" close_trove \
    --owner "$owner" --trove-id "$trove_id" --maximum-debt "$maximum_debt"
  wait_for_ledger
}

PRICE_LOWERED=false
MINTING_PAUSED=false

restore_oracle_price() {
  if [[ "$PRICE_LOWERED" == "true" ]]; then
    log "restoring the mock oracle to the reviewed price"
    if invoke_as "$ADMIN_SOURCE" "$PRICE_FEED" set_price \
      --admin "$ADMIN_ADDRESS" --new-price "$ORIGINAL_PRICE" >/dev/null; then
      wait_for_ledger
      PRICE_LOWERED=false
    else
      log "WARNING: automatic mock-oracle restoration failed"
    fi
  fi
}

restore_minting() {
  if [[ "$MINTING_PAUSED" == "true" ]]; then
    log "unpausing minting debt after interrupted journey"
    if invoke_as "$ADMIN_SOURCE" "$BRANCH_MANAGER" unpause_minting_debt \
      --authority "$ADMIN_ADDRESS" >/dev/null; then
      wait_for_ledger
      MINTING_PAUSED=false
    else
      log "WARNING: automatic unpause_minting_debt failed — admin must unpause manually"
    fi
  fi
}

cleanup_on_exit() {
  restore_minting
  restore_oracle_price
}
trap cleanup_on_exit EXIT

# Assert a negative CLI call failed for an expected contract error code (#N).
# Usage: require_cli_error "label" '#13' "$captured_stderr_and_stdout"
require_cli_error() {
  local label="$1"
  local expected_re="$2"
  local out="$3"
  [[ -n "$out" ]] || die "$label: expected failure output was empty"
  if ! grep -qE "$expected_re" <<<"$out"; then
    die "$label: failed for wrong reason (expected /$expected_re/): $out"
  fi
}

require_positive_decimal() {
  local label="$1"
  local value="$2"
  [[ "$value" =~ ^[0-9]+$ ]] || die "$label must be a non-negative integer (got $value)"
}

lower_oracle_price() {
  invoke_as "$ADMIN_SOURCE" "$PRICE_FEED" set_price \
    --admin "$ADMIN_ADDRESS" --new-price "$LIQUIDATION_PRICE" >/dev/null
  wait_for_ledger
  PRICE_LOWERED=true
}

restore_oracle_price_now() {
  restore_oracle_price
  [[ "$(view_contract "$PRICE_FEED" price | jq -r '.price')" == "$ORIGINAL_PRICE" ]] || die \
    "mock oracle did not return to the reviewed price"
}

"$SCRIPT_DIR/verify.sh"

CURRENT_PRICE="$(view_contract "$PRICE_FEED" price | jq -r '.price')"
if [[ "$CURRENT_PRICE" != "$ORIGINAL_PRICE" ]]; then
  PRICE_LOWERED=true
  restore_oracle_price_now
fi

if [[ "$(jq -r '.journeys.public_testnet.schema_version // empty' "$MANIFEST")" == "" ]]; then
  manifest_update \
    --arg started_at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    --arg a "$JOURNEY_A" --arg b "$JOURNEY_B" --arg c "$JOURNEY_C" \
    --arg original_price "$ORIGINAL_PRICE" \
    '.journeys.public_testnet = {
      schema_version: 1,
      started_at: $started_at,
      accounts: {lifecycle_and_redeemer: $a, provider: $b, liquidation_target: $c},
      original_price: $original_price,
      steps: {},
      troves: {},
      results: {}
    }'
else
  [[ "$(manifest_get '.journeys.public_testnet.accounts.lifecycle_and_redeemer')" == "$JOURNEY_A" ]] || \
    die "journey A differs from the manifest"
  [[ "$(manifest_get '.journeys.public_testnet.accounts.provider')" == "$JOURNEY_B" ]] || \
    die "journey B differs from the manifest"
  [[ "$(manifest_get '.journeys.public_testnet.accounts.liquidation_target')" == "$JOURNEY_C" ]] || \
    die "journey C differs from the manifest"
fi

if ! journey_done trustlines_created; then
  ensure_trustline "journey A" "$JOURNEY_A_SOURCE" "$JOURNEY_A"
  ensure_trustline "journey B" "$JOURNEY_B_SOURCE" "$JOURNEY_B"
  ensure_trustline "journey C" "$JOURNEY_C_SOURCE" "$JOURNEY_C"
  journey_mark trustlines_created
fi

for pair in "$JOURNEY_A_SOURCE:$JOURNEY_A" "$JOURNEY_B_SOURCE:$JOURNEY_B" \
  "$JOURNEY_C_SOURCE:$JOURNEY_C"; do
  source_alias="${pair%%:*}"
  address="${pair#*:}"
  native_balance="$(balance "$XLM_SAC" "$address")"
  (( native_balance >= 4000 * UNIT )) || die \
    "$source_alias needs at least 4,000 XLM for the journey suite"
done

if ! journey_done provider_opened; then
  log "opening the safe Stability Pool provider trove"
  PREVIOUS_ID="$(view_contract "$SORTED_TROVES" tail | jq -r '.')"
  PROVIDER_OPEN="$(open_trove "$JOURNEY_B_SOURCE" "$JOURNEY_B" \
    "$PROVIDER_COLLATERAL" "$PROVIDER_BORROWED" "$PROVIDER_RATE" \
    "$PREVIOUS_ID" null)"
  PROVIDER_ID="$(printf '%s' "$PROVIDER_OPEN" | jq -r '.id')"
  record_trove provider "$PROVIDER_ID"
  journey_mark provider_opened
fi
PROVIDER_ID="$(manifest_get '.journeys.public_testnet.troves.provider')"
[[ "$(trove_status "$PROVIDER_ID")" == "Active" ]] || die "provider trove is not active"

if ! journey_done lifecycle_opened; then
  log "opening the lifecycle trove"
  PREVIOUS_ID="$(view_contract "$SORTED_TROVES" tail | jq -r '.')"
  LIFECYCLE_OPEN="$(open_trove "$JOURNEY_A_SOURCE" "$JOURNEY_A" \
    "$LIFECYCLE_COLLATERAL" "$LIFECYCLE_BORROWED" "$LIFECYCLE_RATE" \
    "$PREVIOUS_ID" null)"
  LIFECYCLE_ID="$(printf '%s' "$LIFECYCLE_OPEN" | jq -r '.id')"
  record_trove lifecycle "$LIFECYCLE_ID"
  journey_mark lifecycle_opened
fi
LIFECYCLE_ID="$(manifest_get '.journeys.public_testnet.troves.lifecycle')"

if ! journey_done authorization_failure_verified; then
  log "verifying that a non-owner cannot withdraw lifecycle collateral"
  BEFORE_UNAUTHORIZED="$(latest_trove "$LIFECYCLE_ID" | jq -r '.entire_collateral')"
  if OUT="$(adjust_trove "$JOURNEY_B_SOURCE" "$JOURNEY_B" "$LIFECYCLE_ID" \
    0 "$UNIT" 0 0 0 2>&1)"; then
    die "unauthorized lifecycle adjustment unexpectedly succeeded"
  fi
  require_cli_error "non-owner lifecycle adjust" \
    '#11|NotTroveOwner|#22|UnauthorizedInterestManager' "$OUT"
  AFTER_UNAUTHORIZED="$(latest_trove "$LIFECYCLE_ID" | jq -r '.entire_collateral')"
  [[ "$AFTER_UNAUTHORIZED" == "$BEFORE_UNAUTHORIZED" ]] || die \
    "failed authorization changed lifecycle collateral"
  journey_mark authorization_failure_verified
fi

if ! journey_done lifecycle_collateral_deposited; then
  CURRENT_COLLATERAL="$(latest_trove "$LIFECYCLE_ID" | jq -r '.entire_collateral')"
  if (( CURRENT_COLLATERAL == LIFECYCLE_COLLATERAL )); then
    log "depositing 50 XLM into the lifecycle trove"
    adjust_trove "$JOURNEY_A_SOURCE" "$JOURNEY_A" "$LIFECYCLE_ID" \
      $((50 * UNIT)) 0 0 0 0 >/dev/null
  elif (( CURRENT_COLLATERAL == LIFECYCLE_COLLATERAL + 50 * UNIT )); then
    log "recovering the already completed lifecycle collateral deposit"
  else
    die "lifecycle trove has unexpected collateral before deposit recovery"
  fi
  journey_mark lifecycle_collateral_deposited
fi

if ! journey_done lifecycle_collateral_withdrawn; then
  log "withdrawing 100 XLM from the lifecycle trove"
  adjust_trove "$JOURNEY_A_SOURCE" "$JOURNEY_A" "$LIFECYCLE_ID" \
    0 $((100 * UNIT)) 0 0 0 >/dev/null
  EXPECTED_COLLATERAL=$((LIFECYCLE_COLLATERAL + 50 * UNIT - 100 * UNIT))
  [[ "$(latest_trove "$LIFECYCLE_ID" | jq -r '.entire_collateral')" == \
    "$EXPECTED_COLLATERAL" ]] || die "lifecycle collateral adjustment mismatch"
  journey_mark lifecycle_collateral_withdrawn
fi

if ! journey_done lifecycle_debt_increased; then
  log "increasing lifecycle debt by 10 starUSD"
  DEBT_BEFORE="$(latest_trove "$LIFECYCLE_ID" | jq -r '.entire_debt')"
  adjust_trove "$JOURNEY_A_SOURCE" "$JOURNEY_A" "$LIFECYCLE_ID" \
    0 0 $((10 * UNIT)) 0 "$MAXIMUM_UPFRONT_FEE" >/dev/null
  DEBT_AFTER="$(latest_trove "$LIFECYCLE_ID" | jq -r '.entire_debt')"
  (( DEBT_AFTER >= DEBT_BEFORE + 10 * UNIT )) || die \
    "lifecycle debt did not increase by the requested amount"
  journey_mark lifecycle_debt_increased
fi

if ! journey_done lifecycle_debt_repaid; then
  LIFECYCLE_STAR="$(balance "$STAR_USD_SAC" "$JOURNEY_A")"
  if (( LIFECYCLE_STAR == 110 * UNIT )); then
    log "repaying 5 starUSD from the lifecycle trove"
    DEBT_BEFORE="$(latest_trove "$LIFECYCLE_ID" | jq -r '.entire_debt')"
    adjust_trove "$JOURNEY_A_SOURCE" "$JOURNEY_A" "$LIFECYCLE_ID" \
      0 0 0 $((5 * UNIT)) 0 >/dev/null
    DEBT_AFTER="$(latest_trove "$LIFECYCLE_ID" | jq -r '.entire_debt')"
    (( DEBT_AFTER < DEBT_BEFORE )) || die "lifecycle repayment did not reduce debt"
  elif (( LIFECYCLE_STAR == 105 * UNIT )); then
    log "recovering the already completed lifecycle debt repayment"
  else
    die "lifecycle borrower has an unexpected starUSD balance before repayment recovery"
  fi
  journey_mark lifecycle_debt_repaid
fi

if ! journey_done lifecycle_closed; then
  log "funding accrued debt and closing the lifecycle trove"
  LIFECYCLE_DEBT="$(latest_trove "$LIFECYCLE_ID" | jq -r '.entire_debt')"
  LIFECYCLE_MAXIMUM_DEBT=$((LIFECYCLE_DEBT + CLOSE_HEADROOM))
  fund_to "$JOURNEY_B_SOURCE" "$JOURNEY_B" "$JOURNEY_A" "$LIFECYCLE_MAXIMUM_DEBT"
  close_trove "$JOURNEY_A_SOURCE" "$JOURNEY_A" "$LIFECYCLE_ID" \
    "$LIFECYCLE_MAXIMUM_DEBT" >/dev/null
  [[ "$(trove_status "$LIFECYCLE_ID")" == "ClosedByOwner" ]] || die \
    "lifecycle trove did not close by owner"
  journey_mark lifecycle_closed
fi

# --- Mint pause (reversible emergency policy) --------------------------------
if ! journey_done mint_pause_opened; then
  log "opening a mint-pause policy trove as journey A"
  PREVIOUS_ID="$(view_contract "$SORTED_TROVES" tail | jq -r '.')"
  PAUSE_OPEN="$(open_trove "$JOURNEY_A_SOURCE" "$JOURNEY_A" \
    "$LIFECYCLE_COLLATERAL" "$LIFECYCLE_BORROWED" "$PAUSE_RATE" \
    "$PREVIOUS_ID" null)"
  PAUSE_ID="$(printf '%s' "$PAUSE_OPEN" | jq -r '.id')"
  record_trove mint_pause "$PAUSE_ID"
  journey_mark mint_pause_opened
fi
PAUSE_ID="$(manifest_get '.journeys.public_testnet.troves.mint_pause')"

if ! journey_done mint_pause_paused; then
  log "pausing minting debt"
  [[ "$(minting_debt_allowed)" == "true" ]] || die "minting must start allowed"
  invoke_as "$ADMIN_SOURCE" "$BRANCH_MANAGER" pause_minting_debt \
    --authority "$ADMIN_ADDRESS" >/dev/null
  wait_for_ledger
  MINTING_PAUSED=true
  [[ "$(minting_debt_allowed)" == "false" ]] || die "minting_debt_allowed stayed true"
  journey_mark mint_pause_paused
fi

if ! journey_done mint_pause_open_rejected; then
  log "verifying open_trove fails with MintingDebtPaused (#13)"
  PREVIOUS_ID="$(view_contract "$SORTED_TROVES" tail | jq -r '.')"
  if OUT="$(open_trove "$JOURNEY_B_SOURCE" "$JOURNEY_B" \
    "$LIFECYCLE_COLLATERAL" "$LIFECYCLE_BORROWED" "$((PAUSE_RATE + RATE_SCALE / 100))" \
    "$PREVIOUS_ID" null 2>&1)"; then
    die "open_trove unexpectedly succeeded while minting was paused"
  fi
  require_cli_error "open while paused" '#13|MintingDebtPaused' "$OUT"
  journey_mark mint_pause_open_rejected
fi

if ! journey_done mint_pause_debt_increase_rejected; then
  log "verifying debt_increase fails with MintingDebtPaused (#13)"
  if OUT="$(adjust_trove "$JOURNEY_A_SOURCE" "$JOURNEY_A" "$PAUSE_ID" \
    0 0 $((10 * UNIT)) 0 "$MAXIMUM_UPFRONT_FEE" 2>&1)"; then
    die "debt_increase unexpectedly succeeded while minting was paused"
  fi
  require_cli_error "debt_increase while paused" '#13|MintingDebtPaused' "$OUT"
  journey_mark mint_pause_debt_increase_rejected
fi

if ! journey_done mint_pause_safe_ops; then
  log "verifying dust repay and collateral deposit while paused"
  DEBT_BEFORE="$(latest_trove "$PAUSE_ID" | jq -r '.entire_debt')"
  adjust_trove "$JOURNEY_A_SOURCE" "$JOURNEY_A" "$PAUSE_ID" \
    0 0 0 "$PAUSE_DUST_REPAY" 0 >/dev/null
  DEBT_AFTER="$(latest_trove "$PAUSE_ID" | jq -r '.entire_debt')"
  (( DEBT_AFTER < DEBT_BEFORE )) || die "dust repayment did not reduce debt while paused"

  COLL_BEFORE="$(latest_trove "$PAUSE_ID" | jq -r '.entire_collateral')"
  adjust_trove "$JOURNEY_A_SOURCE" "$JOURNEY_A" "$PAUSE_ID" \
    $((50 * UNIT)) 0 0 0 0 >/dev/null
  COLL_AFTER="$(latest_trove "$PAUSE_ID" | jq -r '.entire_collateral')"
  (( COLL_AFTER == COLL_BEFORE + 50 * UNIT )) || die \
    "collateral deposit while paused did not apply"
  journey_mark mint_pause_safe_ops
fi

if ! journey_done mint_pause_unpaused; then
  log "unpausing minting and verifying debt increase works again"
  invoke_as "$ADMIN_SOURCE" "$BRANCH_MANAGER" unpause_minting_debt \
    --authority "$ADMIN_ADDRESS" >/dev/null
  wait_for_ledger
  MINTING_PAUSED=false
  [[ "$(minting_debt_allowed)" == "true" ]] || die "minting did not unpause"

  DEBT_BEFORE="$(latest_trove "$PAUSE_ID" | jq -r '.entire_debt')"
  adjust_trove "$JOURNEY_A_SOURCE" "$JOURNEY_A" "$PAUSE_ID" \
    0 0 $((10 * UNIT)) 0 "$MAXIMUM_UPFRONT_FEE" >/dev/null
  DEBT_AFTER="$(latest_trove "$PAUSE_ID" | jq -r '.entire_debt')"
  (( DEBT_AFTER >= DEBT_BEFORE + 10 * UNIT )) || die \
    "debt increase after unpause did not apply"
  journey_mark mint_pause_unpaused
fi

if ! journey_done mint_pause_closed; then
  log "closing the mint-pause policy trove"
  PAUSE_DEBT="$(latest_trove "$PAUSE_ID" | jq -r '.entire_debt')"
  fund_to "$JOURNEY_B_SOURCE" "$JOURNEY_B" "$JOURNEY_A" \
    "$((PAUSE_DEBT + CLOSE_HEADROOM))"
  close_trove "$JOURNEY_A_SOURCE" "$JOURNEY_A" "$PAUSE_ID" \
    "$((PAUSE_DEBT + CLOSE_HEADROOM))" >/dev/null
  [[ "$(trove_status "$PAUSE_ID")" == "ClosedByOwner" ]] || die \
    "mint-pause trove did not close"
  journey_mark mint_pause_closed
fi

# --- TroveNFT ownership transfer ---------------------------------------------
if ! journey_done nft_transfer_opened; then
  log "opening an NFT-transfer trove as journey A"
  PREVIOUS_ID="$(view_contract "$SORTED_TROVES" tail | jq -r '.')"
  NFT_OPEN="$(open_trove "$JOURNEY_A_SOURCE" "$JOURNEY_A" \
    "$LIFECYCLE_COLLATERAL" "$LIFECYCLE_BORROWED" "$NFT_RATE" \
    "$PREVIOUS_ID" null)"
  NFT_ID="$(printf '%s' "$NFT_OPEN" | jq -r '.id')"
  record_trove nft_transfer "$NFT_ID"
  journey_mark nft_transfer_opened
fi
NFT_ID="$(manifest_get '.journeys.public_testnet.troves.nft_transfer')"

if ! journey_done nft_transferred_to_b; then
  log "transferring TroveNFT from A to B"
  [[ "$(nft_owner "$NFT_ID")" == "$JOURNEY_A" ]] || die "NFT owner is not journey A"
  PRINCIPAL_BEFORE="$(latest_trove "$NFT_ID" | jq -r '.trove.debt // .entire_debt')"
  COLL_BEFORE="$(latest_trove "$NFT_ID" | jq -r '.entire_collateral')"
  require_positive_decimal "nft principal before transfer" "$PRINCIPAL_BEFORE"
  require_positive_decimal "nft collateral before transfer" "$COLL_BEFORE"

  invoke_as "$JOURNEY_A_SOURCE" "$TROVE_NFT" transfer \
    --from "$JOURNEY_A" --to "$JOURNEY_B" --token-id "$NFT_ID" >/dev/null
  wait_for_ledger
  [[ "$(nft_owner "$NFT_ID")" == "$JOURNEY_B" ]] || die "NFT owner is not journey B after transfer"
  PRINCIPAL_AFTER="$(latest_trove "$NFT_ID" | jq -r '.trove.debt // .entire_debt')"
  COLL_AFTER="$(latest_trove "$NFT_ID" | jq -r '.entire_collateral')"
  require_positive_decimal "nft principal after transfer" "$PRINCIPAL_AFTER"
  [[ "$PRINCIPAL_AFTER" == "$PRINCIPAL_BEFORE" ]] || die \
    "NFT transfer changed recorded principal"
  [[ "$COLL_AFTER" == "$COLL_BEFORE" ]] || die "NFT transfer changed collateral"
  journey_mark nft_transferred_to_b
fi

if ! journey_done nft_new_owner_adjusted; then
  log "new NFT owner B deposits collateral"
  COLL_BEFORE="$(latest_trove "$NFT_ID" | jq -r '.entire_collateral')"
  require_positive_decimal "nft collateral before B deposit" "$COLL_BEFORE"
  adjust_trove "$JOURNEY_B_SOURCE" "$JOURNEY_B" "$NFT_ID" \
    $((25 * UNIT)) 0 0 0 0 >/dev/null
  [[ "$(latest_trove "$NFT_ID" | jq -r '.entire_collateral')" == \
    "$((COLL_BEFORE + 25 * UNIT))" ]] || die "new NFT owner could not deposit collateral"
  journey_mark nft_new_owner_adjusted
fi

if ! journey_done nft_old_owner_rejected; then
  log "previous NFT owner A cannot adjust (NotTroveOwner #11 or UnauthorizedInterestManager #22)"
  if OUT="$(adjust_trove "$JOURNEY_A_SOURCE" "$JOURNEY_A" "$NFT_ID" \
    "$UNIT" 0 0 0 0 2>&1)"; then
    die "previous NFT owner still able to adjust after transfer"
  fi
  require_cli_error "old owner adjust after NFT transfer" \
    '#11|NotTroveOwner|#22|UnauthorizedInterestManager' "$OUT"
  journey_mark nft_old_owner_rejected
fi

if ! journey_done nft_transferred_back; then
  log "transferring TroveNFT back to A for cleanup"
  invoke_as "$JOURNEY_B_SOURCE" "$TROVE_NFT" transfer \
    --from "$JOURNEY_B" --to "$JOURNEY_A" --token-id "$NFT_ID" >/dev/null
  wait_for_ledger
  [[ "$(nft_owner "$NFT_ID")" == "$JOURNEY_A" ]] || die "NFT did not return to A"
  journey_mark nft_transferred_back
fi

if ! journey_done nft_transfer_closed; then
  log "closing the NFT-transfer trove"
  NFT_DEBT="$(latest_trove "$NFT_ID" | jq -r '.entire_debt')"
  fund_to "$JOURNEY_B_SOURCE" "$JOURNEY_B" "$JOURNEY_A" \
    "$((NFT_DEBT + CLOSE_HEADROOM))"
  close_trove "$JOURNEY_A_SOURCE" "$JOURNEY_A" "$NFT_ID" \
    "$((NFT_DEBT + CLOSE_HEADROOM))" >/dev/null
  [[ "$(trove_status "$NFT_ID")" == "ClosedByOwner" ]] || die \
    "NFT-transfer trove did not close"
  journey_mark nft_transfer_closed
fi

# --- Interest delegate (auth / set / clear only; no time-dependent rate change) -
if ! journey_done interest_delegate_opened; then
  log "opening an interest-delegate trove as journey A"
  PREVIOUS_ID="$(view_contract "$SORTED_TROVES" tail | jq -r '.')"
  DELEGATE_OPEN="$(open_trove "$JOURNEY_A_SOURCE" "$JOURNEY_A" \
    "$LIFECYCLE_COLLATERAL" "$LIFECYCLE_BORROWED" "$DELEGATE_RATE" \
    "$PREVIOUS_ID" null)"
  DELEGATE_ID="$(printf '%s' "$DELEGATE_OPEN" | jq -r '.id')"
  record_trove interest_delegate "$DELEGATE_ID"
  journey_mark interest_delegate_opened
fi
DELEGATE_ID="$(manifest_get '.journeys.public_testnet.troves.interest_delegate')"

if ! journey_done interest_delegate_non_owner_set_rejected; then
  log "non-owner set_interest_delegate must fail (NotTroveOwner #11)"
  if OUT="$(invoke_as "$JOURNEY_B_SOURCE" "$BORROWER_OPERATIONS" set_interest_delegate \
    --owner "$JOURNEY_B" --trove-id "$DELEGATE_ID" --delegate "$JOURNEY_B" \
    --minimum-rate "$MIN_ANNUAL_RATE" --maximum-rate "$MAX_ANNUAL_RATE" \
    --minimum-change-period "$MIN_RATE_CHANGE_PERIOD" 2>&1)"; then
    die "non-owner set_interest_delegate unexpectedly succeeded"
  fi
  require_cli_error "non-owner set_interest_delegate" '#11|NotTroveOwner' "$OUT"
  journey_mark interest_delegate_non_owner_set_rejected
fi

if ! journey_done interest_delegate_set; then
  log "owner sets journey B as interest delegate"
  invoke_as "$JOURNEY_A_SOURCE" "$BORROWER_OPERATIONS" set_interest_delegate \
    --owner "$JOURNEY_A" --trove-id "$DELEGATE_ID" --delegate "$JOURNEY_B" \
    --minimum-rate "$MIN_ANNUAL_RATE" --maximum-rate "$MAX_ANNUAL_RATE" \
    --minimum-change-period "$MIN_RATE_CHANGE_PERIOD" >/dev/null
  wait_for_ledger

  DELEGATE_STATE="$(view_contract "$BORROWER_OPERATIONS" interest_delegate \
    --trove-id "$DELEGATE_ID")"
  DELEGATE_ACCOUNT="$(printf '%s' "$DELEGATE_STATE" | jq -r '
    if type == "object" then
      (.account // .Some.account // empty)
    else
      empty
    end')"
  if [[ -z "$DELEGATE_ACCOUNT" ]]; then
    printf '%s' "$DELEGATE_STATE" | grep -q "$JOURNEY_B" || die \
      "interest_delegate did not record journey B (got $DELEGATE_STATE)"
  else
    [[ "$DELEGATE_ACCOUNT" == "$JOURNEY_B" ]] || die \
      "interest_delegate account mismatch (got $DELEGATE_ACCOUNT)"
  fi
  journey_mark interest_delegate_set
fi

if ! journey_done interest_delegate_non_owner_remove_rejected; then
  log "non-owner remove_interest_delegate must fail (NotTroveOwner #11)"
  if OUT="$(invoke_as "$JOURNEY_B_SOURCE" "$BORROWER_OPERATIONS" remove_interest_delegate \
    --owner "$JOURNEY_B" --trove-id "$DELEGATE_ID" 2>&1)"; then
    die "non-owner remove_interest_delegate unexpectedly succeeded"
  fi
  require_cli_error "non-owner remove_interest_delegate" '#11|NotTroveOwner' "$OUT"
  journey_mark interest_delegate_non_owner_remove_rejected
fi

if ! journey_done interest_delegate_removed; then
  log "owner clears interest delegate"
  invoke_as "$JOURNEY_A_SOURCE" "$BORROWER_OPERATIONS" remove_interest_delegate \
    --owner "$JOURNEY_A" --trove-id "$DELEGATE_ID" >/dev/null
  wait_for_ledger
  journey_mark interest_delegate_removed
fi

if ! journey_done interest_delegate_closed; then
  log "closing the interest-delegate trove"
  DELEGATE_DEBT="$(latest_trove "$DELEGATE_ID" | jq -r '.entire_debt')"
  fund_to "$JOURNEY_B_SOURCE" "$JOURNEY_B" "$JOURNEY_A" \
    "$((DELEGATE_DEBT + CLOSE_HEADROOM))"
  close_trove "$JOURNEY_A_SOURCE" "$JOURNEY_A" "$DELEGATE_ID" \
    "$((DELEGATE_DEBT + CLOSE_HEADROOM))" >/dev/null
  [[ "$(trove_status "$DELEGATE_ID")" == "ClosedByOwner" ]] || die \
    "interest-delegate trove did not close"
  journey_mark interest_delegate_closed
fi

if ! journey_done stability_pool_provided; then
  log "depositing 150 starUSD into the Stability Pool"
  SP_BEFORE="$(view_contract "$STABILITY_POOL" total_deposits | jq -r '.')"
  invoke_as "$JOURNEY_B_SOURCE" "$STABILITY_POOL" provide \
    --depositor "$JOURNEY_B" --amount "$SP_DEPOSIT" --claim true >/dev/null
  wait_for_ledger
  SP_AFTER="$(view_contract "$STABILITY_POOL" total_deposits | jq -r '.')"
  (( SP_AFTER - SP_BEFORE >= SP_DEPOSIT )) || die \
    "Stability Pool total did not increase by the deposit"
  journey_mark stability_pool_provided
fi

if ! journey_done offset_target_opened; then
  log "opening the Stability Pool offset target"
  PREVIOUS_ID="$(view_contract "$SORTED_TROVES" tail | jq -r '.')"
  TARGET_OPEN="$(open_trove "$JOURNEY_C_SOURCE" "$JOURNEY_C" \
    "$TARGET_COLLATERAL" "$TARGET_BORROWED" "$TARGET_RATE" \
    "$PREVIOUS_ID" null)"
  OFFSET_TARGET_ID="$(printf '%s' "$TARGET_OPEN" | jq -r '.id')"
  record_trove offset_target "$OFFSET_TARGET_ID"
  journey_mark offset_target_opened
fi
OFFSET_TARGET_ID="$(manifest_get '.journeys.public_testnet.troves.offset_target')"

if ! journey_done offset_liquidated; then
  log "lowering the mock price and liquidating through the Stability Pool"
  lower_oracle_price
  OFFSET_TOTALS="$(invoke_as "$JOURNEY_A_SOURCE" "$BRANCH_MANAGER" \
    batch_liquidate_troves --liquidator "$JOURNEY_A" \
    --trove-ids "[$OFFSET_TARGET_ID]")"
  wait_for_ledger
  [[ "$(printf '%s' "$OFFSET_TOTALS" | jq -r '.troves_liquidated')" == "1" ]] || die \
    "offset liquidation did not close exactly one trove"
  require_positive "offset debt" "$(printf '%s' "$OFFSET_TOTALS" | jq -r '.debt_offset')"
  require_zero "offset redistribution debt" \
    "$(printf '%s' "$OFFSET_TOTALS" | jq -r '.debt_redistributed')"
  require_positive "liquidation surplus" \
    "$(printf '%s' "$OFFSET_TOTALS" | jq -r '.collateral_surplus')"
  [[ "$(trove_status "$OFFSET_TARGET_ID")" == "ClosedByLiquidation" ]] || die \
    "offset target did not close by liquidation"
  record_result offset_liquidation "$OFFSET_TOTALS"
  journey_mark offset_liquidated
  restore_oracle_price_now
fi

if ! journey_done surplus_claimed; then
  log "claiming the liquidated borrower's collateral surplus"
  CLAIMABLE="$(view_contract "$COLL_SURPLUS_POOL" claimable \
    --account "$JOURNEY_C" | jq -r '.')"
  require_positive "claimable collateral surplus" "$CLAIMABLE"
  CLAIMED="$(invoke_as "$JOURNEY_C_SOURCE" "$BORROWER_OPERATIONS" \
    claim_surplus --owner "$JOURNEY_C" | jq -r '.')"
  wait_for_ledger
  [[ "$CLAIMED" == "$CLAIMABLE" ]] || die \
    "claimed surplus differs from the recorded claimable amount"
  require_zero "remaining collateral surplus" \
    "$(view_contract "$COLL_SURPLUS_POOL" claimable --account "$JOURNEY_C" | jq -r '.')"
  journey_mark surplus_claimed
fi

if ! journey_done stability_pool_withdrawn; then
  log "withdrawing the compounded Stability Pool deposit and collateral gain"
  DEPOSITOR_STATE="$(view_contract "$STABILITY_POOL" depositor --account "$JOURNEY_B")"
  COMPOUNDED="$(printf '%s' "$DEPOSITOR_STATE" | jq -r '.compounded_deposit')"
  COLLATERAL_GAIN="$(printf '%s' "$DEPOSITOR_STATE" | jq -r '.collateral_gain')"
  require_positive "Stability Pool collateral gain" "$COLLATERAL_GAIN"
  PROVIDER_XLM_BEFORE="$(balance "$XLM_SAC" "$JOURNEY_B")"
  WITHDRAWN="$(invoke_as "$JOURNEY_B_SOURCE" "$STABILITY_POOL" withdraw \
    --depositor "$JOURNEY_B" --requested-amount "$COMPOUNDED" --claim true | jq -r '.')"
  wait_for_ledger
  [[ "$WITHDRAWN" == "$COMPOUNDED" ]] || die \
    "Stability Pool withdrawal differs from the compounded deposit"
  PROVIDER_XLM_AFTER="$(balance "$XLM_SAC" "$JOURNEY_B")"
  (( PROVIDER_XLM_AFTER > PROVIDER_XLM_BEFORE )) || die \
    "Stability Pool collateral gain did not reach the provider"
  require_zero "Stability Pool total after full withdrawal" \
    "$(view_contract "$STABILITY_POOL" total_deposits | jq -r '.')"
  journey_mark stability_pool_withdrawn
fi

if ! journey_done redistribution_target_opened; then
  log "opening the full-redistribution liquidation target"
  PREVIOUS_ID="$(view_contract "$SORTED_TROVES" tail | jq -r '.')"
  TARGET_OPEN="$(open_trove "$JOURNEY_C_SOURCE" "$JOURNEY_C" \
    "$TARGET_COLLATERAL" "$TARGET_BORROWED" "$TARGET_RATE" \
    "$PREVIOUS_ID" null)"
  REDISTRIBUTION_TARGET_ID="$(printf '%s' "$TARGET_OPEN" | jq -r '.id')"
  record_trove redistribution_target "$REDISTRIBUTION_TARGET_ID"
  journey_mark redistribution_target_opened
fi
REDISTRIBUTION_TARGET_ID="$(manifest_get '.journeys.public_testnet.troves.redistribution_target')"

if ! journey_done redistribution_liquidated; then
  log "liquidating with an empty Stability Pool to prove redistribution"
  DEFAULT_DEBT_BEFORE="$(view_contract "$DEFAULT_POOL" debt | jq -r '.')"
  lower_oracle_price
  REDISTRIBUTION_TOTALS="$(invoke_as "$JOURNEY_A_SOURCE" "$BRANCH_MANAGER" \
    batch_liquidate_troves --liquidator "$JOURNEY_A" \
    --trove-ids "[$REDISTRIBUTION_TARGET_ID]")"
  wait_for_ledger
  [[ "$(printf '%s' "$REDISTRIBUTION_TOTALS" | jq -r '.troves_liquidated')" == "1" ]] || die \
    "redistribution liquidation did not close exactly one trove"
  require_zero "redistribution offset debt" \
    "$(printf '%s' "$REDISTRIBUTION_TOTALS" | jq -r '.debt_offset')"
  require_positive "redistributed debt" \
    "$(printf '%s' "$REDISTRIBUTION_TOTALS" | jq -r '.debt_redistributed')"
  require_positive "redistributed collateral" \
    "$(printf '%s' "$REDISTRIBUTION_TOTALS" | jq -r '.collateral_redistributed')"
  [[ "$(trove_status "$REDISTRIBUTION_TARGET_ID")" == "ClosedByLiquidation" ]] || die \
    "redistribution target did not close by liquidation"
  DEFAULT_DEBT_AFTER="$(view_contract "$DEFAULT_POOL" debt | jq -r '.')"
  (( DEFAULT_DEBT_AFTER > DEFAULT_DEBT_BEFORE )) || die \
    "DefaultPool debt did not increase after redistribution"
  PROVIDER_REDISTRIBUTED_DEBT="$(latest_trove "$PROVIDER_ID" | \
    jq -r '.redistributed_debt_gain')"
  require_positive "provider redistributed debt gain" "$PROVIDER_REDISTRIBUTED_DEBT"
  record_result redistribution_liquidation "$REDISTRIBUTION_TOTALS"
  journey_mark redistribution_liquidated
  restore_oracle_price_now
fi

if ! journey_done redemption_target_opened; then
  log "opening a lowest-rate normal-redemption target"
  NEXT_ID="$(view_contract "$SORTED_TROVES" head | jq -r '.')"
  REDEMPTION_OPEN="$(open_trove "$JOURNEY_C_SOURCE" "$JOURNEY_C" \
    "$REDEMPTION_COLLATERAL" "$REDEMPTION_BORROWED" "$REDEMPTION_RATE" \
    null "$NEXT_ID")"
  REDEMPTION_TARGET_ID="$(printf '%s' "$REDEMPTION_OPEN" | jq -r '.id')"
  record_trove redemption_target "$REDEMPTION_TARGET_ID"
  journey_mark redemption_target_opened
fi
REDEMPTION_TARGET_ID="$(manifest_get '.journeys.public_testnet.troves.redemption_target')"

if ! journey_done normal_redemption_completed; then
  log "executing the measured one-iteration normal redemption"
  transfer_star_usd "$JOURNEY_B_SOURCE" "$JOURNEY_B" "$JOURNEY_A" \
    "$REDEMPTION_AMOUNT"
  REDEEMER_STAR_BEFORE="$(balance "$STAR_USD_SAC" "$JOURNEY_A")"
  REDEEMER_XLM_BEFORE="$(balance "$XLM_SAC" "$JOURNEY_A")"
  TARGET_DEBT_BEFORE="$(latest_trove "$REDEMPTION_TARGET_ID" | jq -r '.entire_debt')"
  REDEMPTION_RESULT="$(invoke_as "$JOURNEY_A_SOURCE" "$REGISTRY" \
    redeem_collateral --redeemer "$JOURNEY_A" --amount "$REDEMPTION_AMOUNT" \
    --maximum-fee "$RATE_SCALE" --max-iterations 1)"
  wait_for_ledger
  REDEEMED_DEBT="$(printf '%s' "$REDEMPTION_RESULT" | jq -r '.redeemed_debt')"
  COLLATERAL_SENT="$(printf '%s' "$REDEMPTION_RESULT" | jq -r '.collateral_sent')"
  require_positive "redeemed debt" "$REDEEMED_DEBT"
  require_positive "redemption collateral" "$COLLATERAL_SENT"
  [[ "$(printf '%s' "$REDEMPTION_RESULT" | jq -r '.branches_used')" == "1" ]] || die \
    "normal redemption did not use exactly one branch"
  REDEEMER_STAR_AFTER="$(balance "$STAR_USD_SAC" "$JOURNEY_A")"
  REDEEMER_XLM_AFTER="$(balance "$XLM_SAC" "$JOURNEY_A")"
  (( REDEEMER_STAR_BEFORE - REDEEMER_STAR_AFTER == REDEEMED_DEBT )) || die \
    "redeemer starUSD burn does not match redeemed debt"
  (( REDEEMER_XLM_AFTER > REDEEMER_XLM_BEFORE )) || die \
    "normal redemption did not deliver native XLM"
  TARGET_DEBT_AFTER="$(latest_trove "$REDEMPTION_TARGET_ID" | jq -r '.entire_debt')"
  (( TARGET_DEBT_AFTER < TARGET_DEBT_BEFORE )) || die \
    "normal redemption did not reduce the lowest-rate target debt"
  record_result normal_redemption "$REDEMPTION_RESULT"
  journey_mark normal_redemption_completed
fi

if ! journey_done redemption_target_closed; then
  log "closing the post-redemption target trove"
  TARGET_DEBT="$(latest_trove "$REDEMPTION_TARGET_ID" | jq -r '.entire_debt')"
  TARGET_MAXIMUM_DEBT=$((TARGET_DEBT + CLOSE_HEADROOM))
  (( $(balance "$STAR_USD_SAC" "$JOURNEY_C") >= TARGET_MAXIMUM_DEBT )) || die \
    "journey C lacks starUSD to close the redemption target"
  close_trove "$JOURNEY_C_SOURCE" "$JOURNEY_C" "$REDEMPTION_TARGET_ID" \
    "$TARGET_MAXIMUM_DEBT" >/dev/null
  [[ "$(trove_status "$REDEMPTION_TARGET_ID")" == "ClosedByOwner" ]] || die \
    "redemption target did not close by owner"
  journey_mark redemption_target_closed
fi

if ! journey_done provider_closed; then
  log "funding redistributed debt and closing the provider trove"
  PROVIDER_DEBT="$(latest_trove "$PROVIDER_ID" | jq -r '.entire_debt')"
  PROVIDER_MAXIMUM_DEBT=$((PROVIDER_DEBT + CLOSE_HEADROOM))
  fund_to "$JOURNEY_C_SOURCE" "$JOURNEY_C" "$JOURNEY_B" \
    "$PROVIDER_MAXIMUM_DEBT"
  close_trove "$JOURNEY_B_SOURCE" "$JOURNEY_B" "$PROVIDER_ID" \
    "$PROVIDER_MAXIMUM_DEBT" >/dev/null
  [[ "$(trove_status "$PROVIDER_ID")" == "ClosedByOwner" ]] || die \
    "provider trove did not close by owner"
  journey_mark provider_closed
fi

restore_oracle_price_now
FINAL_ACTIVE_COUNT="$(view_contract "$TROVE_MANAGER" active_count | jq -r '.')"
[[ "$FINAL_ACTIVE_COUNT" == "2" ]] || die \
  "journey cleanup expected the original two active troves (got $FINAL_ACTIVE_COUNT)"
require_zero "final Stability Pool total" \
  "$(view_contract "$STABILITY_POOL" total_deposits | jq -r '.')"
"$SCRIPT_DIR/verify.sh"

manifest_update \
  --arg completed_at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  --arg active_count "$FINAL_ACTIVE_COUNT" \
  --arg default_pool_debt "$(view_contract "$DEFAULT_POOL" debt | jq -r '.')" \
  --arg default_pool_collateral \
    "$(view_contract "$DEFAULT_POOL" accounted_collateral | jq -r '.')" \
  '.journeys.public_testnet.completed_at = $completed_at
   | .journeys.public_testnet.final_state = {
       active_trove_count: $active_count,
       stability_pool_total: "0",
       oracle_price: .journeys.public_testnet.original_price,
       default_pool_debt: $default_pool_debt,
       default_pool_collateral: $default_pool_collateral
     }
   | .steps.public_testnet_journeys = true'

trap - EXIT
log "public Testnet journey suite passed and cleaned up all journey-created active troves"
