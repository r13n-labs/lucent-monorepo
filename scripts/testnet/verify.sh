#!/usr/bin/env bash

# Read-only verification of the generated manifest against testnet. It checks
# exact deployed Wasm bytes, SAC/admin relationships, one-time bindings, and
# the pending or active branch record.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=common.sh
source "$SCRIPT_DIR/common.sh"

require_common_tools
require_deployment_network
require_value ADMIN_SOURCE
[[ -f "$MANIFEST" ]] || die "manifest not found: $MANIFEST"

SCHEMA_VERSION="$(manifest_get '.schema_version')"
CONTRACT_VERSION_POLICY="$(manifest_get '.source.contract_version_policy // "legacy"')"
EXPECTED_DEFAULT_POOL_VERSION=1
EXPECTED_ACTIVE_POOL_STORAGE_VERSION=2
EXPECTED_CONTROLLER_STORAGE_VERSION=2
EXPECTED_SORTED_TROVES_STORAGE_VERSION=2
EXPECTED_BORROWER_OPERATIONS_STORAGE_VERSION=2
case "$SCHEMA_VERSION" in
  9)
    SORTED_CONTRACT_KEY=sorted_positions
    SORTED_LABEL=SortedPositions
    TROVE_GETTER=position
    TROVE_ID_ARGS=(--position-id)
    BOOTSTRAP_ID_PATH=.bootstrap.position_id
    BOOTSTRAP_OPENED_STEP=bootstrap_position_opened
    EXPECTED_ACTIVE_POOL_VERSION=3
    EXPECTED_STABILITY_POOL_VERSION=1
    EXPECTED_SORTED_TROVES_VERSION=2
    EXPECTED_TROVE_MANAGER_VERSION=4
    EXPECTED_TROVE_MANAGER_STORAGE_VERSION=2
    EXPECTED_TROVE_NFT_VERSION=1
    EXPECTED_CONTROLLER_VERSION=2
    EXPECTED_BORROWER_OPERATIONS_VERSION=4
    EXPECTED_BRANCH_MANAGER_VERSION=7
    EXPECTED_BRANCH_MANAGER_STORAGE_VERSION=2
    EXPECTED_REGISTRY_VERSION=7
    EXPECTED_REGISTRY_STORAGE_VERSION=3
    EXPECTED_COORDINATOR_VERSION=2
    ;;
  10|11|12|13|14)
    SORTED_CONTRACT_KEY=sorted_troves
    SORTED_LABEL=SortedTroves
    TROVE_GETTER=trove
    TROVE_ID_ARGS=(--trove-id)
    BOOTSTRAP_ID_PATH=.bootstrap.trove_id
    BOOTSTRAP_OPENED_STEP=bootstrap_trove_opened
    EXPECTED_ACTIVE_POOL_VERSION=5
    EXPECTED_STABILITY_POOL_VERSION=3
    EXPECTED_SORTED_TROVES_VERSION=3
    EXPECTED_TROVE_MANAGER_VERSION=6
    EXPECTED_TROVE_MANAGER_STORAGE_VERSION=3
    EXPECTED_TROVE_NFT_VERSION=2
    EXPECTED_CONTROLLER_VERSION=3
    EXPECTED_BORROWER_OPERATIONS_VERSION=7
    EXPECTED_BRANCH_MANAGER_VERSION=12
    EXPECTED_BRANCH_MANAGER_STORAGE_VERSION=5
    EXPECTED_REGISTRY_VERSION=9
    EXPECTED_REGISTRY_STORAGE_VERSION=5
    EXPECTED_COORDINATOR_VERSION=3
    if [[ "$SCHEMA_VERSION" =~ ^(11|12|13|14)$ ]]; then
      EXPECTED_BORROWER_OPERATIONS_VERSION=8
      EXPECTED_BRANCH_MANAGER_VERSION=13
      EXPECTED_REGISTRY_VERSION=10
    fi
    if [[ "$SCHEMA_VERSION" =~ ^(12|13|14)$ ]]; then
      EXPECTED_ACTIVE_POOL_VERSION=6
      EXPECTED_DEFAULT_POOL_VERSION=2
      EXPECTED_BRANCH_MANAGER_VERSION=14
      EXPECTED_REGISTRY_VERSION=11
    fi
    ;;
  *) die "manifest schema mismatch: expected schema 9, 10, 11, 12, 13 or 14, got $SCHEMA_VERSION" ;;
esac

case "$CONTRACT_VERSION_POLICY" in
  legacy) ;;
  mainnet-v1)
    EXPECTED_ACTIVE_POOL_VERSION=1
    EXPECTED_ACTIVE_POOL_STORAGE_VERSION=1
    EXPECTED_DEFAULT_POOL_VERSION=1
    EXPECTED_STABILITY_POOL_VERSION=1
    EXPECTED_SORTED_TROVES_VERSION=1
    EXPECTED_SORTED_TROVES_STORAGE_VERSION=1
    EXPECTED_TROVE_MANAGER_VERSION=1
    EXPECTED_TROVE_MANAGER_STORAGE_VERSION=1
    EXPECTED_TROVE_NFT_VERSION=1
    EXPECTED_CONTROLLER_VERSION=1
    EXPECTED_CONTROLLER_STORAGE_VERSION=1
    EXPECTED_BORROWER_OPERATIONS_VERSION=1
    EXPECTED_BORROWER_OPERATIONS_STORAGE_VERSION=1
    EXPECTED_BRANCH_MANAGER_VERSION=1
    EXPECTED_BRANCH_MANAGER_STORAGE_VERSION=1
    EXPECTED_REGISTRY_VERSION=1
    EXPECTED_REGISTRY_STORAGE_VERSION=1
    EXPECTED_COORDINATOR_VERSION=1
    ;;
  *) die "unsupported contract version policy: $CONTRACT_VERSION_POLICY" ;;
esac

if [[ "$SCHEMA_VERSION" =~ ^(10|11|12|13|14)$ ]]; then
  require_manifest_profile_match
fi

ADMIN_ADDRESS="$(manifest_get '.accounts.admin')"
SOURCE_ADDRESS="$(resolve_address "$ADMIN_SOURCE" "${LUCENT_ADMIN_ADDRESS:-}")"
[[ "$SOURCE_ADDRESS" == "$ADMIN_ADDRESS" ]] || die \
  "LUCENT_ADMIN_SOURCE does not match the manifest admin"
if [[ "${LUCENT_DEPLOYMENT_MODE:-testnet}" != testnet ]]; then
  ADMIN_ADDRESS="$(release_admin)"
  release_multisig policy
fi

XLM_SAC="$(manifest_get '.assets.native_xlm_sac')"
STAR_USD_SAC="$(manifest_get '.assets.star_usd.sac')"
ISSUER="$(manifest_get '.accounts.star_usd_issuer')"
TREASURY="$(manifest_get '.accounts.treasury')"
REGISTRY="$(contract_address collateral_registry)"
CONTROLLER="$(contract_address star_usd_controller)"
# Prefer production adapter if present in the manifest; else mock test oracle.
PRICE_FEED_KIND="$(manifest_get '.price_feed.kind')"
if [[ -z "$PRICE_FEED_KIND" || "$PRICE_FEED_KIND" == "null" ]]; then
  PRICE_FEED_KIND=mock
fi
if [[ -n "$(contract_address xlm_usd_price_feed)" ]]; then
  PRICE_FEED_CONTRACT_NAME=xlm_usd_price_feed
  PRICE_FEED="$(contract_address xlm_usd_price_feed)"
  PRICE_FEED_KIND=production_sep40
elif [[ -n "$(contract_address xlm_usd_test_oracle)" ]]; then
  PRICE_FEED_CONTRACT_NAME=xlm_usd_test_oracle
  PRICE_FEED="$(contract_address xlm_usd_test_oracle)"
else
  die "manifest is missing both xlm_usd_price_feed and xlm_usd_test_oracle"
fi
ACTIVE_POOL="$(contract_address active_pool)"
DEFAULT_POOL="$(contract_address default_pool)"
COLL_SURPLUS_POOL="$(contract_address coll_surplus_pool)"
STABILITY_POOL="$(contract_address stability_pool)"
TROVE_MANAGER="$(contract_address trove_manager)"
TROVE_NFT="$(contract_address trove_nft)"
SORTED_TROVES="$(contract_address "$SORTED_CONTRACT_KEY")"
BORROWER_OPERATIONS="$(contract_address borrower_operations)"
BRANCH_MANAGER="$(contract_address branch_manager)"
COORDINATOR="$(contract_address branch_registration_coordinator)"

for pair in \
  "native_xlm_sac:$XLM_SAC" "star_usd_sac:$STAR_USD_SAC" \
  "collateral_registry:$REGISTRY" "star_usd_controller:$CONTROLLER" \
  "${PRICE_FEED_CONTRACT_NAME}:$PRICE_FEED" "active_pool:$ACTIVE_POOL" \
  "default_pool:$DEFAULT_POOL" "coll_surplus_pool:$COLL_SURPLUS_POOL" \
  "stability_pool:$STABILITY_POOL" "trove_manager:$TROVE_MANAGER" \
  "trove_nft:$TROVE_NFT" \
  "$SORTED_CONTRACT_KEY:$SORTED_TROVES" "borrower_operations:$BORROWER_OPERATIONS" \
  "branch_manager:$BRANCH_MANAGER" "branch_registration_coordinator:$COORDINATOR"; do
  require_contract_address "${pair%%:*}" "${pair#*:}"
done

canonical_json() {
  jq -Sc .
}

expect_scalar() {
  local label="$1"
  local contract="$2"
  local function="$3"
  local expected="$4"
  shift 4
  local actual
  actual="$(view_contract "$contract" "$function" "$@" | jq -r '.')"
  [[ "$actual" == "$expected" ]] || die \
    "$label mismatch: expected $expected, got $actual"
  log "verified $label"
}

expect_json() {
  local label="$1"
  local contract="$2"
  local function="$3"
  local expected="$4"
  shift 4
  local actual_canonical expected_canonical
  actual_canonical="$(view_contract "$contract" "$function" "$@" | canonical_json)"
  expected_canonical="$(printf '%s' "$expected" | canonical_json)"
  [[ "$actual_canonical" == "$expected_canonical" ]] || die \
    "$label mismatch: expected $expected_canonical, got $actual_canonical"
  log "verified $label"
}

expect_failure() {
  local label="$1"
  local contract="$2"
  shift 2
  if view_contract "$contract" "$@" >/dev/null 2>&1; then
    die "$label unexpectedly succeeded"
  fi
  log "verified $label"
}

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
while IFS=$'\t' read -r name address expected_hash; do
  output="$TMP_DIR/$name.wasm"
  stellar contract fetch \
    --quiet "${NETWORK_ARGS[@]}" --id "$address" --out-file "$output"
  actual_hash="$(wasm_hash "$output")"
  [[ "$actual_hash" == "$expected_hash" ]] || die \
    "$name Wasm hash mismatch: expected $expected_hash, got $actual_hash"
  log "verified $name Wasm hash"
done < <(jq -r '.contracts | to_entries[] | [.key, .value.address, .value.wasm_hash] | @tsv' "$MANIFEST")

DERIVED_XLM_SAC="$(stellar contract id asset "${NETWORK_ARGS[@]}" --asset native)"
DERIVED_XLM_SAC="${DERIVED_XLM_SAC//\"/}"
[[ "$DERIVED_XLM_SAC" == "$XLM_SAC" ]] || die "native XLM SAC derivation mismatch"
if [[ "${LUCENT_DEPLOYMENT_MODE:-testnet}" != testnet ]]; then
  CLASSIC_STAR_USD="$(manifest_get '.assets.star_usd.code'):$ISSUER"
  [[ "$(manifest_get '.assets.star_usd.classic_asset')" == "$CLASSIC_STAR_USD" ]] || die "starUSD asset/issuer mismatch"
  DERIVED_STAR_USD_SAC="$(stellar contract id asset "${NETWORK_ARGS[@]}" --asset "$CLASSIC_STAR_USD" | tr -d '"')"
  [[ "$DERIVED_STAR_USD_SAC" == "$STAR_USD_SAC" ]] || die "starUSD SAC derivation mismatch"
  expect_scalar "starUSD token precision" "$STAR_USD_SAC" decimals 7
fi

[[ "$(manifest_get '.source.build.optimized')" == "true" ]] || die \
  "manifest does not record optimized artifacts"
[[ "$(manifest_get '.source.build.locked')" == "true" ]] || die \
  "manifest does not record a locked dependency build"
[[ -n "$(manifest_get '.source.cargo_lock_sha256')" ]] || die \
  "manifest does not record Cargo.lock"
[[ -n "$(manifest_get '.source.toolchain.stellar_cli')" ]] || die \
  "manifest does not record Stellar CLI"
[[ -n "$(manifest_get '.source.toolchain.rustc')" ]] || die \
  "manifest does not record rustc"
[[ -n "$(manifest_get '.source.toolchain.cargo')" ]] || die \
  "manifest does not record Cargo"
[[ "$(manifest_get '.security.star_usd_issuer_lock')" == "all_signers_disabled" ]] || die \
  "manifest does not require the starUSD issuer lock"
[[ "$(manifest_get '.security.star_usd_issuer_flags')" == "permissionless_no_clawback" ]] || die \
  "manifest does not require safe starUSD issuer flags"
[[ "$ISSUER" != "$ADMIN_ADDRESS" ]] || die "starUSD issuer must differ from protocol admin"
step_done star_usd_issuer_locked || die "manifest does not record the starUSD issuer lock"
expect_scalar "starUSD SAC admin" "$STAR_USD_SAC" admin "$CONTROLLER"
require_account_locked "starUSD issuer" "$ISSUER"
require_safe_issuer_flags "starUSD issuer" "$ISSUER"
log "verified starUSD issuer has no active signers or privileged asset flags"
require_trustline "treasury starUSD" "$TREASURY" \
  "$(manifest_get '.assets.star_usd.classic_asset')"
log "verified treasury starUSD trustline"

expect_scalar "registry admin" "$REGISTRY" lucent_admin "$ADMIN_ADDRESS"
expect_scalar "registry implementation version" "$REGISTRY" version \
  "$EXPECTED_REGISTRY_VERSION"
expect_scalar "registry storage version" "$REGISTRY" storage_version \
  "$EXPECTED_REGISTRY_STORAGE_VERSION"
expect_scalar "registry starUSD" "$REGISTRY" star_usd "$STAR_USD_SAC"
if [[ "${LUCENT_DEPLOYMENT_MODE:-testnet}" != testnet ]]; then
  verify_release_pause_guardians "$ADMIN_ADDRESS"
elif [[ "$SCHEMA_VERSION" =~ ^(10|11|12|13|14)$ ]]; then
  expect_scalar "registry pause guardian" "$REGISTRY" pause_guardian "$ADMIN_ADDRESS"
fi
EXPECTED_INITIAL_COLLATERALS="$(jq -c '.initial_collaterals' "$MANIFEST")"
if step_done branch_activated; then
  expect_json "consumed initial collateral exemptions" "$REGISTRY" initial_collaterals '[]'
  expect_scalar "consumed XLM initial exemption" "$REGISTRY" is_initial_collateral false \
    --token "$XLM_SAC"
else
  expect_json "initial collateral exemptions" "$REGISTRY" initial_collaterals \
    "$EXPECTED_INITIAL_COLLATERALS"
  expect_scalar "XLM initial exemption" "$REGISTRY" is_initial_collateral true \
    --token "$XLM_SAC"
fi
if [[ "$SCHEMA_VERSION" == "14" ]]; then
  for component in "$ACTIVE_POOL" "$DEFAULT_POOL" "$COLL_SURPLUS_POOL" \
    "$STABILITY_POOL" "$SORTED_TROVES" "$TROVE_MANAGER" "$TROVE_NFT" \
    "$BORROWER_OPERATIONS" "$BRANCH_MANAGER"; do
    expect_scalar "component admin registry" "$component" admin_registry "$REGISTRY"
    expect_scalar "component current admin" "$component" admin "$ADMIN_ADDRESS"
  done
  if [[ "$PRICE_FEED_CONTRACT_NAME" == "xlm_usd_price_feed" ]]; then
    expect_scalar "price-feed admin registry" "$PRICE_FEED" admin_registry "$REGISTRY"
  fi
fi

expect_scalar "controller admin" "$CONTROLLER" admin "$ADMIN_ADDRESS"
expect_scalar "controller implementation version" "$CONTROLLER" version \
  "$EXPECTED_CONTROLLER_VERSION"
expect_scalar "controller storage version" "$CONTROLLER" storage_version "$EXPECTED_CONTROLLER_STORAGE_VERSION"
expect_scalar "controller SAC" "$CONTROLLER" sac "$STAR_USD_SAC"
expect_scalar "controller registry" "$CONTROLLER" collateral_registry "$REGISTRY"
expect_scalar "coordinator registry" "$COORDINATOR" registry "$REGISTRY"
expect_scalar "coordinator registry admin" "$COORDINATOR" registry_admin "$ADMIN_ADDRESS"
expect_scalar "coordinator implementation version" "$COORDINATOR" version \
  "$EXPECTED_COORDINATOR_VERSION"
expect_scalar "coordinator storage version" "$COORDINATOR" storage_version 1

if [[ "${LUCENT_DEPLOYMENT_MODE:-testnet}" == rehearsal && "$PRICE_FEED_KIND" != production_sep40 ]]; then
  expect_scalar "test-oracle admin" "$PRICE_FEED" admin "$(manifest_get '.accounts.admin')"
else
  expect_scalar "price-feed admin" "$PRICE_FEED" admin "$ADMIN_ADDRESS"
fi
expect_scalar "price-feed asset" "$PRICE_FEED" asset "$XLM_SAC"
if [[ "$PRICE_FEED_CONTRACT_NAME" == "xlm_usd_price_feed" ]]; then
  # Production adapter: verify the live price path and complete source policy.
  EXPECTED_PRICE_FEED_VERSION=3
  if [[ "$SCHEMA_VERSION" =~ ^(11|12|13|14)$ ]]; then
    EXPECTED_PRICE_FEED_VERSION=4
    step_done price_feed_branch_bound || die "manifest does not record the price-feed branch binding"
    expect_scalar "price-feed branch binding" "$PRICE_FEED" branch_manager "$BRANCH_MANAGER"
    expect_scalar "price-feed terminal mode" "$PRICE_FEED" is_terminal false
  fi
  if [[ "$CONTRACT_VERSION_POLICY" == "mainnet-v1" ]]; then EXPECTED_PRICE_FEED_VERSION=1; fi
  expect_scalar "price-feed implementation version" "$PRICE_FEED" version "$EXPECTED_PRICE_FEED_VERSION"
  expect_scalar "price-feed storage version" "$PRICE_FEED" storage_version "$EXPECTED_PRICE_FEED_VERSION"
  if [[ "$SCHEMA_VERSION" =~ ^(13|14)$ ]]; then
    expect_scalar "price-feed max age" "$PRICE_FEED" max_age "$(jq -r '[.price_feed.primary.max_age, .price_feed.secondary.max_age // 0] | map(tonumber) | max' "$MANIFEST")"
  else
    expect_scalar "price-feed source max age" "$PRICE_FEED" source_max_age \
      "$(manifest_get '.price_feed.source_max_age')"
    expect_scalar "price-feed max age" "$PRICE_FEED" max_age \
      "$(manifest_get '.price_feed.source_max_age')"
  fi
  if [[ "$SCHEMA_VERSION" =~ ^(11|12|13|14)$ ]]; then
    PRICE_VIEW="$(view_contract "$BRANCH_MANAGER" fetch_price)"
    [[ "$(printf '%s' "$PRICE_VIEW" | jq -r '.new_failure')" == "false" ]] || die \
      "production price feed detected terminal failure during verification"
    PRICE_VALUE="$(printf '%s' "$PRICE_VIEW" | jq -r '.price.price // empty')"
  else
    PRICE_VIEW="$(view_contract "$PRICE_FEED" price)"
    PRICE_VALUE="$(printf '%s' "$PRICE_VIEW" | jq -r '.price // empty')"
  fi
  [[ -n "$PRICE_VALUE" && "$PRICE_VALUE" != "null" && "$PRICE_VALUE" -gt 0 ]] || die \
    "production price feed price() did not return a positive price: $PRICE_VIEW"
  log "verified production price feed price is positive"
  EXPECTED_PRICE_FEED_CONFIG="$(production_price_feed_config_json)"
  expect_json "primary SEP-40 source" "$PRICE_FEED" primary \
    "$(printf '%s' "$EXPECTED_PRICE_FEED_CONFIG" | jq -c '.primary')"
  expect_json "price-feed source policy" "$PRICE_FEED" source_policy \
    "$(printf '%s' "$EXPECTED_PRICE_FEED_CONFIG" | jq -c '.source_policy')"
else
  # Preserve verification of the immutable schema-9 deployment while requiring
  # the schema-specific version for test-oracle artifacts with explicit
  # failure simulation and the branch fetch interface.
  EXPECTED_PRICE_FEED_VERSION=3
  if [[ "$SCHEMA_VERSION" =~ ^(11|12|13|14)$ ]]; then
    EXPECTED_PRICE_FEED_VERSION=4
  fi
  if [[ "$(manifest_get '.contracts.xlm_usd_test_oracle.wasm_hash')" == \
    "04a84f9880ee38e7ea131c8b9b0a9db143f50e1b8d9b4269761ed22abcf5768d" ]]; then
    EXPECTED_PRICE_FEED_VERSION=1
  fi
  if [[ "$CONTRACT_VERSION_POLICY" == "mainnet-v1" ]]; then EXPECTED_PRICE_FEED_VERSION=1; fi
  expect_scalar "price-feed implementation version" "$PRICE_FEED" version "$EXPECTED_PRICE_FEED_VERSION"
  expect_scalar "price-feed storage version" "$PRICE_FEED" storage_version 1
  expect_scalar "price-feed max age" "$PRICE_FEED" max_age "$(manifest_get '.price_feed.max_age')"
  LAST_GOOD_PRICE="$(view_contract "$PRICE_FEED" last_good_price)"
  [[ "$(printf '%s' "$LAST_GOOD_PRICE" | jq -r '.price')" == "$(manifest_get '.price_feed.initial_price')" ]] || \
    die "price-feed price differs from the deployment manifest"
fi
expect_scalar "ActivePool admin" "$ACTIVE_POOL" admin "$ADMIN_ADDRESS"
expect_scalar "ActivePool implementation version" "$ACTIVE_POOL" version \
  "$EXPECTED_ACTIVE_POOL_VERSION"
expect_scalar "ActivePool storage version" "$ACTIVE_POOL" storage_version "$EXPECTED_ACTIVE_POOL_STORAGE_VERSION"
expect_scalar "ActivePool collateral" "$ACTIVE_POOL" collateral_sac "$XLM_SAC"
expect_scalar "ActivePool binding" "$ACTIVE_POOL" roles_bound true
expect_json "ActivePool roles" "$ACTIVE_POOL" roles "$(jq -c '.configuration.active_pool_roles' "$MANIFEST")"
expect_scalar "ActivePool stability yield split" "$ACTIVE_POOL" stability_pool_yield_split \
  "$(manifest_get '.risk_parameters.stability_pool_yield_split')"

expect_scalar "DefaultPool admin" "$DEFAULT_POOL" admin "$ADMIN_ADDRESS"
expect_scalar "DefaultPool implementation version" "$DEFAULT_POOL" version "$EXPECTED_DEFAULT_POOL_VERSION"
expect_scalar "DefaultPool storage version" "$DEFAULT_POOL" storage_version 1
expect_scalar "DefaultPool collateral" "$DEFAULT_POOL" collateral_sac "$XLM_SAC"
expect_scalar "DefaultPool binding" "$DEFAULT_POOL" roles_bound true
expect_scalar "DefaultPool ActivePool" "$DEFAULT_POOL" active_pool "$ACTIVE_POOL"
expect_scalar "DefaultPool TroveManager" "$DEFAULT_POOL" trove_manager "$TROVE_MANAGER"

expect_scalar "CollSurplusPool admin" "$COLL_SURPLUS_POOL" admin "$ADMIN_ADDRESS"
expect_scalar "CollSurplusPool implementation version" "$COLL_SURPLUS_POOL" version 1
expect_scalar "CollSurplusPool storage version" "$COLL_SURPLUS_POOL" storage_version 1
expect_scalar "CollSurplusPool collateral" "$COLL_SURPLUS_POOL" collateral "$XLM_SAC"
expect_scalar "CollSurplusPool binding" "$COLL_SURPLUS_POOL" roles_bound true
expect_scalar "CollSurplusPool TroveManager" "$COLL_SURPLUS_POOL" trove_manager "$TROVE_MANAGER"
expect_scalar "CollSurplusPool BorrowerOperations" "$COLL_SURPLUS_POOL" borrower_operations "$BORROWER_OPERATIONS"
expect_scalar "CollSurplusPool BranchManager" "$COLL_SURPLUS_POOL" branch_manager "$BRANCH_MANAGER"

expect_scalar "StabilityPool collateral" "$STABILITY_POOL" collateral "$XLM_SAC"
expect_scalar "StabilityPool implementation version" "$STABILITY_POOL" version \
  "$EXPECTED_STABILITY_POOL_VERSION"
expect_scalar "StabilityPool storage version" "$STABILITY_POOL" storage_version 1
expect_scalar "StabilityPool starUSD" "$STABILITY_POOL" star_usd "$STAR_USD_SAC"
expect_scalar "StabilityPool BranchManager" "$STABILITY_POOL" branch_manager "$BRANCH_MANAGER"
expect_scalar "StabilityPool minimum reserve" "$STABILITY_POOL" minimum_reserve \
  "$(manifest_get '.risk_parameters.minimum_stability_pool_balance')"
expect_scalar "StabilityPool component binding" "$STABILITY_POOL" matches_components true \
  --active-pool "$ACTIVE_POOL" \
  --trove-manager "$TROVE_MANAGER" \
  --star-usd-controller "$CONTROLLER" \
  --branch-manager "$BRANCH_MANAGER"

expect_scalar "$SORTED_LABEL TroveManager" "$SORTED_TROVES" trove_manager "$TROVE_MANAGER"
expect_scalar "$SORTED_LABEL implementation version" "$SORTED_TROVES" version \
  "$EXPECTED_SORTED_TROVES_VERSION"
expect_scalar "$SORTED_LABEL storage version" "$SORTED_TROVES" storage_version "$EXPECTED_SORTED_TROVES_STORAGE_VERSION"
expect_scalar "TroveManager admin" "$TROVE_MANAGER" admin "$ADMIN_ADDRESS"
expect_scalar "TroveManager implementation version" "$TROVE_MANAGER" version \
  "$EXPECTED_TROVE_MANAGER_VERSION"
expect_scalar "TroveManager storage version" "$TROVE_MANAGER" storage_version \
  "$EXPECTED_TROVE_MANAGER_STORAGE_VERSION"
expect_scalar "TroveManager collateral" "$TROVE_MANAGER" collateral_sac "$XLM_SAC"
expect_json "TroveManager roles" "$TROVE_MANAGER" roles "$(jq -c '.configuration.trove_manager_roles' "$MANIFEST")"

expect_scalar "TroveNFT admin" "$TROVE_NFT" admin "$ADMIN_ADDRESS"
expect_scalar "TroveNFT implementation version" "$TROVE_NFT" version \
  "$EXPECTED_TROVE_NFT_VERSION"
expect_scalar "TroveNFT storage version" "$TROVE_NFT" storage_version 1
expect_scalar "TroveNFT binding" "$TROVE_NFT" roles_bound true
expect_scalar "TroveNFT TroveManager" "$TROVE_NFT" trove_manager "$TROVE_MANAGER"
expect_scalar "TroveNFT BorrowerOperations" "$TROVE_NFT" borrower_operations "$BORROWER_OPERATIONS"
expect_scalar "TroveNFT name" "$TROVE_NFT" name "$(manifest_get '.trove_nft.name')"
expect_scalar "TroveNFT symbol" "$TROVE_NFT" symbol "$(manifest_get '.trove_nft.symbol')"
expect_scalar "TroveNFT base URI" "$TROVE_NFT" base_uri "$(manifest_get '.trove_nft.base_uri')"
expect_scalar "TroveNFT component binding" "$TROVE_NFT" matches_components true \
  --trove-manager "$TROVE_MANAGER" --borrower-operations "$BORROWER_OPERATIONS"
# Deployments recorded before the on-chain renderer serve `base_uri + id`.
TROVE_NFT_RENDERER="$(jq -r '.contracts.trove_nft_renderer.address // empty' "$MANIFEST")"
if [[ "${LUCENT_DEPLOYMENT_MODE:-testnet}" != testnet && -z "$TROVE_NFT_RENDERER" ]]; then
  die "release manifest requires the on-chain trove NFT renderer"
fi
if [[ -n "$TROVE_NFT_RENDERER" ]]; then
  require_contract_address trove_nft_renderer "$TROVE_NFT_RENDERER"
  expect_scalar "TroveNFT renderer" "$TROVE_NFT" renderer "$TROVE_NFT_RENDERER"
  expect_scalar "TroveNFT renderer version" "$TROVE_NFT_RENDERER" version 1
  expect_scalar "TroveNFT renderer branch" "$TROVE_NFT_RENDERER" branch_manager "$BRANCH_MANAGER"
fi

expect_scalar "BorrowerOperations admin" "$BORROWER_OPERATIONS" admin "$ADMIN_ADDRESS"
expect_scalar "BorrowerOperations implementation version" "$BORROWER_OPERATIONS" version \
  "$EXPECTED_BORROWER_OPERATIONS_VERSION"
expect_scalar "BorrowerOperations storage version" "$BORROWER_OPERATIONS" storage_version "$EXPECTED_BORROWER_OPERATIONS_STORAGE_VERSION"
expect_scalar "BorrowerOperations collateral" "$BORROWER_OPERATIONS" collateral_sac "$XLM_SAC"
expect_scalar "BorrowerOperations starUSD" "$BORROWER_OPERATIONS" star_usd_sac "$STAR_USD_SAC"
expect_scalar "BorrowerOperations binding" "$BORROWER_OPERATIONS" components_bound true
expect_json "BorrowerOperations roles" "$BORROWER_OPERATIONS" roles "$(jq -c '.configuration.borrower_operations_roles' "$MANIFEST")"

expect_scalar "BranchManager admin" "$BRANCH_MANAGER" admin "$ADMIN_ADDRESS"
expect_scalar "BranchManager implementation version" "$BRANCH_MANAGER" version \
  "$EXPECTED_BRANCH_MANAGER_VERSION"
expect_scalar "BranchManager storage version" "$BRANCH_MANAGER" storage_version \
  "$EXPECTED_BRANCH_MANAGER_STORAGE_VERSION"
expect_scalar "BranchManager collateral" "$BRANCH_MANAGER" collateral "$XLM_SAC"
if [[ "$SCHEMA_VERSION" =~ ^(10|11|12|13|14)$ ]]; then
  if [[ "${LUCENT_DEPLOYMENT_MODE:-testnet}" == testnet ]]; then
    expect_scalar "BranchManager pause guardian" "$BRANCH_MANAGER" pause_guardian "$ADMIN_ADDRESS"
  fi
fi
expect_json "BranchManager roles" "$BRANCH_MANAGER" roles "$(jq -c '.configuration.branch_manager_roles' "$MANIFEST")"
EXPECTED_RISK_PARAMETERS="$(jq -c '.risk_parameters' "$MANIFEST" | risk_parameters_for_cli)"
expect_json "BranchManager risk parameters" "$BRANCH_MANAGER" risk_parameters "$EXPECTED_RISK_PARAMETERS"
if [[ "${LUCENT_DEPLOYMENT_MODE:-testnet}" != testnet ]]; then
  expect_scalar "BranchManager not shut down" "$BRANCH_MANAGER" shutdown_time 0
  if step_done public_launch || { step_done public_launch_requested && \
    [[ "$(view_contract "$BRANCH_MANAGER" minting_debt_allowed | jq -r .)" == true ]]; }; then
    # After launch, an emergency pause is valid and must not prevent the admin
    # handover. This verifier never changes the current pause state.
    MINTING_ALLOWED="$(view_contract "$BRANCH_MANAGER" minting_debt_allowed | jq -r .)"
    [[ "$MINTING_ALLOWED" == true || "$MINTING_ALLOWED" == false ]] || die "invalid public borrowing state"
    log "verified launched branch; borrowing allowed: $MINTING_ALLOWED"
    expect_scalar "BranchManager bootstrap complete" "$BRANCH_MANAGER" bootstrapping false
  else
    if ! step_done public_launch_requested; then
      expect_scalar "BranchManager launch pause" "$BRANCH_MANAGER" minting_debt_allowed false
    fi
    if step_done bootstrap_trove_opened; then
      verify_release_bootstrap
      if step_done branch_bootstrapped; then
        expect_scalar "BranchManager bootstrap complete" "$BRANCH_MANAGER" bootstrapping false
      fi
    else
      expect_scalar "BranchManager bootstrap state" "$BRANCH_MANAGER" bootstrapping true
    fi
  fi
elif step_done branch_bootstrapped; then
  expect_scalar "BranchManager public minting" "$BRANCH_MANAGER" minting_debt_allowed true
  if [[ "$SCHEMA_VERSION" =~ ^(10|11|12|13|14)$ ]]; then
    expect_scalar "BranchManager bootstrap complete" "$BRANCH_MANAGER" bootstrapping false
  fi
  BOOTSTRAP_TROVE_ID="$(manifest_get "$BOOTSTRAP_ID_PATH")"
  BOOTSTRAP_TROVE="$(view_contract "$TROVE_MANAGER" "$TROVE_GETTER" \
    "${TROVE_ID_ARGS[@]}" "$BOOTSTRAP_TROVE_ID")"
  [[ "$(view_contract "$TROVE_NFT" owner_of --token-id "$BOOTSTRAP_TROVE_ID" | jq -r '.')" == "$ADMIN_ADDRESS" ]] || \
    die "bootstrap trove is not owned by the manifest admin"
  [[ "$(printf '%s' "$BOOTSTRAP_TROVE" | jq -r '.status')" == "Active" ]] || \
    die "bootstrap trove is not active"
elif step_done "$BOOTSTRAP_OPENED_STEP"; then
  # Permit recovery when the unpause transaction succeeded immediately before
  # the local manifest step was written. bootstrap-branch.sh revalidates the
  # admin-owned trove before recording completion.
  MINTING_ALLOWED="$(view_contract "$BRANCH_MANAGER" minting_debt_allowed | jq -r '.')"
  [[ "$MINTING_ALLOWED" == "true" || "$MINTING_ALLOWED" == "false" ]] || die \
    "BranchManager returned an invalid minting-debt state"
  if [[ "$SCHEMA_VERSION" =~ ^(10|11|12|13|14)$ ]]; then
    BOOTSTRAPPING="$(view_contract "$BRANCH_MANAGER" bootstrapping | jq -r '.')"
    [[ "$BOOTSTRAPPING" == "true" || "$BOOTSTRAPPING" == "false" ]] || die \
      "BranchManager returned an invalid bootstrap state"
  fi
else
  expect_scalar "BranchManager bootstrap pause" "$BRANCH_MANAGER" minting_debt_allowed false
  if [[ "$SCHEMA_VERSION" =~ ^(10|11|12|13|14)$ ]]; then
    expect_scalar "BranchManager bootstrap state" "$BRANCH_MANAGER" bootstrapping true
  fi
fi

if step_done registration_authority_set; then
  expect_scalar "registry registration authority" "$REGISTRY" branch_factory "$COORDINATOR"
else
  expect_failure "unset registry registration authority" "$REGISTRY" branch_factory
fi

EXPECTED_BRANCH="$(jq -cn \
  --arg token "$XLM_SAC" --arg tm "$TROVE_MANAGER" --arg nft "$TROVE_NFT" --arg sp "$STABILITY_POOL" \
  --arg bo "$BORROWER_OPERATIONS" --arg ap "$ACTIVE_POOL" --arg bm "$BRANCH_MANAGER" \
  '{token:$token,trove_manager:$tm,trove_nft:$nft,stability_pool:$sp,borrower_operations:$bo,active_pool:$ap,branch_manager:$bm}')"

if step_done branch_activated; then
  expect_scalar "active XLM branch" "$REGISTRY" is_branch_active true --token "$XLM_SAC"
  expect_json "registered XLM branch" "$REGISTRY" get_branch "$EXPECTED_BRANCH" --token "$XLM_SAC"
  expect_scalar "active XLM BorrowerOperations" "$REGISTRY" is_borrower_operations true \
    --operator "$BORROWER_OPERATIONS"
  expect_scalar "active XLM ActivePool" "$REGISTRY" is_active_pool true \
    --operator "$ACTIVE_POOL"
  expect_scalar "active XLM TroveManager" "$REGISTRY" is_trove_manager true \
    --operator "$TROVE_MANAGER"
  expect_scalar "registered XLM TroveNFT" "$REGISTRY" get_trove_nft "$TROVE_NFT" \
    --token "$XLM_SAC"
  expect_scalar "active XLM StabilityPool" "$REGISTRY" is_stability_pool true \
    --operator "$STABILITY_POOL"
  expect_scalar "active XLM BranchManager" "$REGISTRY" is_branch_manager true \
    --operator "$BRANCH_MANAGER"
  expect_scalar "registered exit BorrowerOperations" "$REGISTRY" is_registered_borrower_ops true \
    --operator "$BORROWER_OPERATIONS"
  expect_scalar "registered exit TroveManager" "$REGISTRY" is_registered_trove_manager true \
    --operator "$TROVE_MANAGER"
  expect_scalar "registered exit StabilityPool" "$REGISTRY" is_registered_stability_pool true \
    --operator "$STABILITY_POOL"
  expect_scalar "registered exit BranchManager" "$REGISTRY" is_registered_branch_manager true \
    --operator "$BRANCH_MANAGER"
  expect_scalar "controller XLM BorrowerOperations minter" "$CONTROLLER" is_authorized_minter true \
    --operator "$BORROWER_OPERATIONS"
  expect_scalar "controller XLM ActivePool minter" "$CONTROLLER" is_authorized_minter true \
    --operator "$ACTIVE_POOL"
  expect_scalar "controller XLM BorrowerOperations burner" "$CONTROLLER" is_authorized_burner true \
    --operator "$BORROWER_OPERATIONS"
  expect_scalar "controller XLM TroveManager burner" "$CONTROLLER" is_authorized_burner true \
    --operator "$TROVE_MANAGER"
  expect_scalar "controller XLM StabilityPool burner" "$CONTROLLER" is_authorized_burner true \
    --operator "$STABILITY_POOL"
  expect_scalar "controller XLM BranchManager burner" "$CONTROLLER" is_authorized_burner true \
    --operator "$BRANCH_MANAGER"
elif step_done branch_proposed; then
  PENDING="$(view_contract "$REGISTRY" pending_branch --token "$XLM_SAC")"
  ACTUAL_BRANCH="$(printf '%s' "$PENDING" | jq -c '.branch')"
  [[ "$(printf '%s' "$ACTUAL_BRANCH" | canonical_json)" == "$(printf '%s' "$EXPECTED_BRANCH" | canonical_json)" ]] || \
    die "pending XLM branch differs from the deployment manifest"
  [[ "$(printf '%s' "$PENDING" | jq -r '.executable_at')" == \
    "$(printf '%s' "$PENDING" | jq -r '.proposed_at')" ]] || \
    die "initial XLM branch unexpectedly has an activation delay"
  log "verified pending XLM branch (executable_at=$(printf '%s' "$PENDING" | jq -r '.executable_at'))"
fi

if [[ "${LUCENT_DEPLOYMENT_MODE:-testnet}" != testnet ]]; then
  if [[ "${LUCENT_RELEASE_PHASE:-}" == bootstrap-branch ]]; then
    release_ttl verify --allow-pending-bootstrap
  else
    release_ttl verify
  fi
fi
log "all manifest checks passed"
