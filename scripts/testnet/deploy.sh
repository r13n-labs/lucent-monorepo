#!/usr/bin/env bash

# Shared deployment engine for the native-XLM branch. It deliberately stops
# before assigning the registry's irreversible registration authority; review
# the generated manifest and then run propose-branch.sh.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=common.sh
source "$SCRIPT_DIR/common.sh"

require_common_tools
require_deployment_network
require_value ADMIN_SOURCE
require_value LUCENT_STAR_USD_ISSUER_SOURCE
if [[ "${LUCENT_DEPLOYMENT_MODE:-testnet}" == testnet ]]; then require_value LUCENT_TREASURY_SOURCE; fi

ISSUER_SOURCE="$LUCENT_STAR_USD_ISSUER_SOURCE"
TREASURY_SOURCE="${LUCENT_TREASURY_SOURCE:-}"
ASSET_CODE="${LUCENT_STAR_USD_ASSET_CODE:-starUSD}"
# Release preflight normalizes an omitted fallback to empty. Only an unset
# testnet input inherits the historical URL; an explicit empty value stays empty.
TROVE_NFT_BASE_URI="${LUCENT_TROVE_NFT_BASE_URI-https://testnet.lucent.money/troves/xlm/}"
TROVE_NFT_NAME="${LUCENT_TROVE_NFT_NAME:-Lucent XLM Trove}"
TROVE_NFT_SYMBOL="${LUCENT_TROVE_NFT_SYMBOL:-LUCENTXLM}"

validate_deployment_profile
DEPLOYMENT_PROFILE_PATH="$(deployment_profile_repo_path)"
if [[ "${LUCENT_DEPLOYMENT_MODE:-testnet}" != testnet ]]; then require_release_source; fi
DEPLOYMENT_PROFILE_SHA256="$(wasm_hash "$DEPLOYMENT_PROFILE")"
DEPLOYMENT_NAME="$(jq -r '.name' "$DEPLOYMENT_PROFILE")"
PRICE_FEED_CONFIGURATION="$(jq -c '.price_feed' "$DEPLOYMENT_PROFILE")"
PRICE_FEED_KIND="$(price_feed_kind)"
INITIAL_XLM_PRICE="$(printf '%s' "$PRICE_FEED_CONFIGURATION" | jq -r '.initial_price // empty')"
PRICE_FEED_MAX_AGE="$(printf '%s' "$PRICE_FEED_CONFIGURATION" | jq -r '.max_age // empty')"
RISK_PARAMETERS="$(jq -c '.risk_parameters' "$DEPLOYMENT_PROFILE")"
RISK_PARAMETERS_ARG="$(printf '%s' "$RISK_PARAMETERS" | risk_parameters_for_cli)"

case "$PRICE_FEED_KIND" in
  mock|test_oracle|"")
    PRICE_FEED_ARTIFACT=xlm_usd_test_oracle
    PRICE_FEED_CONTRACT_NAME=xlm_usd_test_oracle
    ;;
  production_sep40)
    [[ "$(jq -r .profile_schema_version "$DEPLOYMENT_PROFILE")" == "2" ]] || die "the current price feed requires profile_schema_version 2; use the v2 profile for a fresh deployment"
    PRICE_FEED_ARTIFACT=xlm_usd_price_feed
    PRICE_FEED_CONTRACT_NAME=xlm_usd_price_feed
    log "deployment profile uses production_sep40 adapter ($PRICE_FEED_ARTIFACT)"
    ;;
  *)
    die "unsupported price_feed.kind '$PRICE_FEED_KIND'"
    ;;
esac

byte_length() {
  LC_ALL=C printf '%s' "$1" | wc -c | tr -d '[:space:]'
}

# Artifact bytes can change when any build-tool version changes. Updating one
# of these values requires rebuilding, reviewing, and recording new hashes.
EXPECTED_STELLAR_CLI_VERSION="stellar 27.0.0 (5a7c5fe76530bf4248477ac812fc757146b98cc4)"
EXPECTED_RUSTC_VERSION="rustc 1.95.0 (59807616e 2026-04-14)"
EXPECTED_CARGO_VERSION="cargo 1.95.0 (f2d3ce0bd 2026-03-21)"

ADMIN_ADDRESS="$(resolve_address "$ADMIN_SOURCE" "${LUCENT_ADMIN_ADDRESS:-}")"
ISSUER_ADDRESS="$(resolve_address "$ISSUER_SOURCE" "${LUCENT_STAR_USD_ISSUER_ADDRESS:-}")"
if [[ "${LUCENT_DEPLOYMENT_MODE:-testnet}" == testnet ]]; then
  TREASURY_ADDRESS="$(resolve_address "$TREASURY_SOURCE" "${LUCENT_TREASURY_ADDRESS:-}")"
else
  TREASURY_ADDRESS="$LUCENT_TREASURY_ADDRESS"
fi
require_account_address LUCENT_ADMIN_ADDRESS "$ADMIN_ADDRESS"
require_account_address LUCENT_STAR_USD_ISSUER_ADDRESS "$ISSUER_ADDRESS"
require_account_address LUCENT_TREASURY_ADDRESS "$TREASURY_ADDRESS"

[[ "$ADMIN_ADDRESS" != "$TREASURY_ADDRESS" ]] || die \
  "the treasury must differ from the initial deployer"
[[ "$ISSUER_ADDRESS" != "$ADMIN_ADDRESS" ]] || die \
  "the starUSD issuer cannot equal the protocol admin because the issuer is permanently locked"
[[ "$ISSUER_ADDRESS" != "$TREASURY_ADDRESS" ]] || die \
  "the issuer cannot hold its own issued asset; use a separate treasury"
[[ "$ASSET_CODE" =~ ^[[:alnum:]]{1,12}$ ]] || die \
  "LUCENT_STAR_USD_ASSET_CODE must contain 1-12 alphanumeric characters"
[[ "$(byte_length "$TROVE_NFT_BASE_URI")" -le 200 ]] || die \
  "Trove NFT base URI exceeds 200 bytes"
[[ "$(byte_length "$TROVE_NFT_NAME")" -le 40 ]] || die \
  "Trove NFT name exceeds 40 bytes"
[[ "$(byte_length "$TROVE_NFT_SYMBOL")" -le 10 ]] || die \
  "Trove NFT symbol exceeds 10 bytes"
[[ "${LUCENT_CONFIRM_STAR_USD_ISSUER_LOCK:-}" == "yes" ]] || die \
  "deploy.sh permanently locks the issuer; rerun with LUCENT_CONFIRM_STAR_USD_ISSUER_LOCK=yes"
if [[ "${LUCENT_DEPLOYMENT_MODE:-testnet}" != testnet ]]; then require_release_accounts; fi

cd "$ROOT_DIR"
STELLAR_CLI_VERSION="$(stellar --version)"
STELLAR_CLI_VERSION="${STELLAR_CLI_VERSION%%$'\n'*}"
RUSTC_VERSION="$(rustc --version)"
CARGO_VERSION="$(cargo --version)"
[[ "$STELLAR_CLI_VERSION" == "$EXPECTED_STELLAR_CLI_VERSION" ]] || die \
  "Stellar CLI toolchain mismatch: expected '$EXPECTED_STELLAR_CLI_VERSION', got '$STELLAR_CLI_VERSION'"
[[ "$RUSTC_VERSION" == "$EXPECTED_RUSTC_VERSION" ]] || die \
  "Rust toolchain mismatch: expected '$EXPECTED_RUSTC_VERSION', got '$RUSTC_VERSION'"
[[ "$CARGO_VERSION" == "$EXPECTED_CARGO_VERSION" ]] || die \
  "Cargo toolchain mismatch: expected '$EXPECTED_CARGO_VERSION', got '$CARGO_VERSION'"

log "building optimized Wasm artifacts with locked dependencies"
stellar contract build --optimize --locked

if [[ "${LUCENT_DEPLOYMENT_MODE:-testnet}" == testnet && ! -f "$MANIFEST" && -n "$(git status --porcelain)" && "${LUCENT_ALLOW_DIRTY:-0}" != "1" ]]; then
  die "refusing to deploy a dirty worktree; commit it or set LUCENT_ALLOW_DIRTY=1"
fi

mkdir -p "$(dirname "$MANIFEST")"
GIT_COMMIT="$(git rev-parse HEAD)"
CARGO_LOCK_SHA256="$(wasm_hash "$ROOT_DIR/Cargo.lock")"
GIT_DIRTY=false
if [[ -n "$(git status --porcelain)" ]]; then
  GIT_DIRTY=true
fi

ARTIFACTS='{}'
for artifact in \
  collateral_registry star_usd_controller "$PRICE_FEED_ARTIFACT" active_pool \
  default_pool coll_surplus_pool stability_pool trove_manager sorted_troves \
  borrower_operations trove_nft trove_nft_renderer branch_manager \
  branch_registration_coordinator; do
  path="$(wasm_path "$artifact")"
  [[ -f "$path" ]] || die "missing optimized Wasm: $path"
  hash="$(wasm_hash "$path")"
  ARTIFACTS="$(jq -cn --argjson current "$ARTIFACTS" --arg name "$artifact" --arg hash "$hash" \
    '$current + {($name): $hash}')"
done

XLM_SAC="$(stellar contract id asset "${NETWORK_ARGS[@]}" --asset native)"
XLM_SAC="${XLM_SAC//\"/}"
require_contract_address native_xlm_sac "$XLM_SAC"
INITIAL_COLLATERALS="$(jq -cn --arg xlm "$XLM_SAC" '[$xlm]')"
STAR_USD_ASSET="$ASSET_CODE:$ISSUER_ADDRESS"

if [[ ! -f "$MANIFEST" ]]; then
  NEW_MANIFEST="$(mktemp "${MANIFEST}.new.XXXXXX")"
  jq -n \
    --arg created_at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    --arg deployment "$DEPLOYMENT_NAME" \
    --arg network "$NETWORK" \
    --arg git_commit "$GIT_COMMIT" \
    --argjson git_dirty "$GIT_DIRTY" \
    --arg stellar_cli_version "$STELLAR_CLI_VERSION" \
    --arg rustc_version "$RUSTC_VERSION" \
    --arg cargo_version "$CARGO_VERSION" \
    --arg cargo_lock_sha256 "$CARGO_LOCK_SHA256" \
    --arg deployment_profile_path "$DEPLOYMENT_PROFILE_PATH" \
    --arg deployment_profile_sha256 "$DEPLOYMENT_PROFILE_SHA256" \
    --arg admin "$ADMIN_ADDRESS" \
    --arg issuer "$ISSUER_ADDRESS" \
    --arg treasury "$TREASURY_ADDRESS" \
    --arg asset_code "$ASSET_CODE" \
    --arg asset "$STAR_USD_ASSET" \
    --arg xlm_sac "$XLM_SAC" \
    --argjson initial_collaterals "$INITIAL_COLLATERALS" \
    --argjson price_feed "$PRICE_FEED_CONFIGURATION" \
    --arg trove_nft_base_uri "$TROVE_NFT_BASE_URI" \
    --arg trove_nft_name "$TROVE_NFT_NAME" \
    --arg trove_nft_symbol "$TROVE_NFT_SYMBOL" \
    --argjson risk "$RISK_PARAMETERS" \
    --argjson artifacts "$ARTIFACTS" \
    '{
      schema_version: 14,
      deployment: $deployment,
      created_at: $created_at,
      network: $network,
      source: {
        git_commit: $git_commit,
        contract_version_policy: "mainnet-v1",
        dirty: $git_dirty,
        cargo_lock_sha256: $cargo_lock_sha256,
        deployment_profile: {
          path: $deployment_profile_path,
          sha256: $deployment_profile_sha256
        },
        build: {optimized: true, locked: true},
        toolchain: {
          stellar_cli: $stellar_cli_version,
          rustc: $rustc_version,
          cargo: $cargo_version
        }
      },
      accounts: {admin: $admin, star_usd_issuer: $issuer, treasury: $treasury},
      security: {
        star_usd_issuer_lock: "all_signers_disabled",
        star_usd_issuer_flags: "permissionless_no_clawback"
      },
      assets: {
        native_xlm_sac: $xlm_sac,
        star_usd: {code: $asset_code, classic_asset: $asset, sac: null}
      },
      initial_collaterals: $initial_collaterals,
      price_feed: $price_feed,
      trove_nft: {
        base_uri: $trove_nft_base_uri,
        name: $trove_nft_name,
        symbol: $trove_nft_symbol
      },
      risk_parameters: $risk,
      artifacts: $artifacts,
      contracts: {},
      steps: {}
    }' >"$NEW_MANIFEST"
  if [[ "${LUCENT_DEPLOYMENT_MODE:-testnet}" != testnet ]]; then
    jq --argjson release "$(release_plan)" \
      --argjson plan "$(bootstrap_plan)" \
      '.release = $release | .bootstrap_plan = $plan' \
      "$NEW_MANIFEST" >"${NEW_MANIFEST}.release"
    mv "${NEW_MANIFEST}.release" "$NEW_MANIFEST"
  fi
  mv "$NEW_MANIFEST" "$MANIFEST"
else
  [[ "$(manifest_get '.schema_version')" == "14" ]] || die \
    "manifest schema mismatch; start a fresh reviewed deployment"
  require_manifest_profile_match
  EXPECTED_TROVE_NFT_METADATA="$(jq -cn \
    --arg base_uri "$TROVE_NFT_BASE_URI" --arg name "$TROVE_NFT_NAME" --arg symbol "$TROVE_NFT_SYMBOL" \
    '{base_uri:$base_uri,name:$name,symbol:$symbol}')"
  [[ "$(jq -cS '.trove_nft' "$MANIFEST")" == "$(printf '%s' "$EXPECTED_TROVE_NFT_METADATA" | jq -cS .)" ]] || die \
    "manifest Trove NFT metadata mismatch"
  [[ "$(manifest_get '.network')" == "$NETWORK" ]] || die "manifest network mismatch"
  [[ "$(manifest_get '.accounts.admin')" == "$ADMIN_ADDRESS" ]] || die "manifest admin mismatch"
  [[ "$(manifest_get '.accounts.star_usd_issuer')" == "$ISSUER_ADDRESS" ]] || die "manifest issuer mismatch"
  [[ "$(manifest_get '.accounts.treasury')" == "$TREASURY_ADDRESS" ]] || die "manifest treasury mismatch"
  [[ "$(manifest_get '.assets.native_xlm_sac')" == "$XLM_SAC" ]] || die "manifest XLM SAC mismatch"
  [[ "$(jq -cS '.initial_collaterals' "$MANIFEST")" == "$(printf '%s' "$INITIAL_COLLATERALS" | jq -cS .)" ]] || die \
    "manifest initial collateral set mismatch"
  [[ "$(manifest_get '.security.star_usd_issuer_lock')" == "all_signers_disabled" ]] || die \
    "manifest does not require the starUSD issuer lock"
  [[ "$(manifest_get '.security.star_usd_issuer_flags')" == "permissionless_no_clawback" ]] || die \
    "manifest does not require safe starUSD issuer flags"
  [[ "$(manifest_get '.source.git_commit')" == "$GIT_COMMIT" ]] || die "manifest source commit mismatch"
  [[ "$(manifest_get '.source.contract_version_policy')" == "mainnet-v1" ]] || die \
    "manifest contract version policy mismatch; start a fresh deployment"
  [[ "$(manifest_get '.source.cargo_lock_sha256')" == "$CARGO_LOCK_SHA256" ]] || die \
    "manifest Cargo.lock hash mismatch"
  [[ "$(manifest_get '.source.build.optimized')" == "true" ]] || die \
    "manifest does not record optimized artifacts"
  [[ "$(manifest_get '.source.build.locked')" == "true" ]] || die \
    "manifest does not record a locked dependency build"
  [[ "$(manifest_get '.source.toolchain.stellar_cli')" == "$STELLAR_CLI_VERSION" ]] || die \
    "manifest Stellar CLI version mismatch"
  [[ "$(manifest_get '.source.toolchain.rustc')" == "$RUSTC_VERSION" ]] || die \
    "manifest rustc version mismatch"
  [[ "$(manifest_get '.source.toolchain.cargo')" == "$CARGO_VERSION" ]] || die \
    "manifest Cargo version mismatch"
  [[ "$(jq -cS '.artifacts' "$MANIFEST")" == "$(printf '%s' "$ARTIFACTS" | jq -cS .)" ]] || die \
    "optimized Wasm artifacts differ from the manifest; start a reviewed deployment instead of resuming"
fi

if [[ "${LUCENT_DEPLOYMENT_MODE:-testnet}" != testnet ]]; then
  pin_release_manifest
  release_multisig pin-policy
fi

# Mainnet already has the native SAC. A fresh local ledger must instantiate it
# before the registry validates its constructor-approved collateral contract.
if [[ "${LUCENT_DEPLOYMENT_MODE:-testnet}" == rehearsal ]]; then
  if ! view_contract "$XLM_SAC" decimals >/dev/null 2>&1; then
    stellar contract asset deploy --quiet "${NETWORK_ARGS[@]}" \
      --source-account "$ADMIN_SOURCE" --asset native >/dev/null
  fi
fi
if [[ "${LUCENT_DEPLOYMENT_MODE:-testnet}" != testnet ]]; then
  [[ "$(view_contract "$XLM_SAC" decimals | jq -r .)" == 7 ]] || die "native XLM SAC is unavailable or invalid"
fi

STAR_USD_SAC="$(manifest_get '.assets.star_usd.sac')"
if [[ -z "$STAR_USD_SAC" ]]; then
  EXPECTED_STAR_USD_SAC="$(stellar contract id asset "${NETWORK_ARGS[@]}" --asset "$STAR_USD_ASSET" | tr -d '\"')"
  if view_contract "$EXPECTED_STAR_USD_SAC" admin >/dev/null 2>&1; then
    STAR_USD_SAC="$EXPECTED_STAR_USD_SAC"
    log "recovering existing starUSD SAC"
  else
    log "deploying the starUSD Stellar Asset Contract"
    STAR_USD_SAC="$(stellar contract asset deploy \
      --quiet "${NETWORK_ARGS[@]}" --source-account "$ISSUER_SOURCE" --asset "$STAR_USD_ASSET")"
  fi
  STAR_USD_SAC="${STAR_USD_SAC//\"/}"
  STAR_USD_SAC="${STAR_USD_SAC//$'\n'/}"
  require_contract_address star_usd_sac "$STAR_USD_SAC"
  manifest_update --arg sac "$STAR_USD_SAC" '.assets.star_usd.sac = $sac'
else
  require_contract_address star_usd_sac "$STAR_USD_SAC"
  log "reusing starUSD SAC at $STAR_USD_SAC"
fi

if ! step_done treasury_trustline; then
  log "creating or refreshing the treasury starUSD trustline"
  if [[ "${LUCENT_DEPLOYMENT_MODE:-testnet}" != testnet ]]; then
    if ! trustline_exists "$TREASURY_ADDRESS" "$STAR_USD_ASSET" 2>/dev/null; then
      release_multisig transact --step treasury_trustline
    fi
  else
    stellar tx new change-trust \
      --quiet \
      --no-cache \
      "${NETWORK_ARGS[@]}" \
      --source-account "$TREASURY_SOURCE" \
      --line "$STAR_USD_ASSET" >/dev/null
  fi
  require_trustline "treasury starUSD" "$TREASURY_ADDRESS" "$STAR_USD_ASSET"
  if [[ "${LUCENT_DEPLOYMENT_MODE:-testnet}" != testnet ]]; then record_multisig_completion treasury_trustline; fi
  mark_step treasury_trustline
fi

REGISTRY="$(deploy_contract collateral_registry collateral_registry \
  --star-usd "$STAR_USD_SAC" \
  --lucent-admin "$ADMIN_ADDRESS" \
  --initial-collaterals "$INITIAL_COLLATERALS")"
CONTROLLER="$(deploy_contract star_usd_controller star_usd_controller \
  --admin "$ADMIN_ADDRESS" \
  --sac "$STAR_USD_SAC")"

if ! step_done star_usd_admin_transferred; then
  ACTUAL_SAC_ADMIN="$(view_contract "$STAR_USD_SAC" admin | jq -r .)"
  if [[ "$ACTUAL_SAC_ADMIN" != "$CONTROLLER" ]]; then
    [[ "$ACTUAL_SAC_ADMIN" == "$ISSUER_ADDRESS" ]] || die "starUSD SAC has unexpected administration"
    log "transferring starUSD SAC administration to the controller"
    invoke_as "$ISSUER_SOURCE" "$STAR_USD_SAC" set_admin \
      --new-admin "$CONTROLLER" >/dev/null
  fi
  [[ "$(view_contract "$STAR_USD_SAC" admin | jq -r .)" == "$CONTROLLER" ]] || die "starUSD admin transfer verification failed"
  mark_step star_usd_admin_transferred
fi

invoke_admin_step controller_registry_bound "$CONTROLLER" set_collateral_registry \
  --admin "$ADMIN_ADDRESS" \
  --registry "$REGISTRY"

if ! step_done star_usd_issuer_locked; then
  ACTUAL_SAC_ADMIN="$(view_contract "$STAR_USD_SAC" admin | jq -r '.')"
  [[ "$ACTUAL_SAC_ADMIN" == "$CONTROLLER" ]] || die \
    "refusing to lock the issuer before the controller holds SAC administration"
  ACTUAL_CONTROLLER_ADMIN="$(view_contract "$CONTROLLER" admin | jq -r '.')"
  [[ "$ACTUAL_CONTROLLER_ADMIN" == "$ADMIN_ADDRESS" ]] || die \
    "refusing to lock the issuer because the controller admin is incorrect"
  ACTUAL_CONTROLLER_SAC="$(view_contract "$CONTROLLER" sac | jq -r '.')"
  [[ "$ACTUAL_CONTROLLER_SAC" == "$STAR_USD_SAC" ]] || die \
    "refusing to lock the issuer because the controller SAC is incorrect"
  ACTUAL_CONTROLLER_REGISTRY="$(view_contract "$CONTROLLER" collateral_registry | jq -r '.')"
  [[ "$ACTUAL_CONTROLLER_REGISTRY" == "$REGISTRY" ]] || die \
    "refusing to lock the issuer before the controller is bound to the reviewed registry"
  ACTUAL_REGISTRY_ADMIN="$(view_contract "$REGISTRY" lucent_admin | jq -r '.')"
  [[ "$ACTUAL_REGISTRY_ADMIN" == "$ADMIN_ADDRESS" ]] || die \
    "refusing to lock the issuer because the registry admin is incorrect"
  ACTUAL_REGISTRY_SAC="$(view_contract "$REGISTRY" star_usd | jq -r '.')"
  [[ "$ACTUAL_REGISTRY_SAC" == "$STAR_USD_SAC" ]] || die \
    "refusing to lock the issuer because the registry SAC is incorrect"

  ISSUER_ACCOUNT="$(fetch_account "$ISSUER_ADDRESS")"
  account_has_safe_issuer_flags "$ISSUER_ACCOUNT" || die \
    "issuer must have auth-required, auth-revocable, and clawback flags disabled before locking"
  ACTIVE_SIGNER_COUNT="$(account_active_signer_count "$ISSUER_ACCOUNT")"
  MASTER_WEIGHT="$(account_master_weight "$ISSUER_ACCOUNT" "$ISSUER_ADDRESS")"

  if [[ "$ACTIVE_SIGNER_COUNT" == "0" && "$MASTER_WEIGHT" == "0" ]]; then
    log "recovering already-completed starUSD issuer lock"
  else
    [[ "$ACTIVE_SIGNER_COUNT" == "1" && "$MASTER_WEIGHT" -gt 0 ]] || die \
      "issuer must have only its active master signer before locking (master weight=$MASTER_WEIGHT, active signers=$ACTIVE_SIGNER_COUNT)"
    log "permanently disabling the classic starUSD issuer account"
    stellar tx new set-options \
      --quiet \
      "${NETWORK_ARGS[@]}" \
      --source-account "$ISSUER_SOURCE" \
      --master-weight 0 >/dev/null
  fi

  ISSUER_LOCKED=false
  for _ in {1..10}; do
    if account_is_locked "$ISSUER_ADDRESS" 2>/dev/null; then
      ISSUER_LOCKED=true
      break
    fi
    sleep 1
  done
  [[ "$ISSUER_LOCKED" == "true" ]] || die \
    "starUSD issuer lock transaction completed but Horizon has not confirmed the locked account"
  mark_step star_usd_issuer_locked
fi
require_account_locked "starUSD issuer" "$ISSUER_ADDRESS"
require_safe_issuer_flags "starUSD issuer" "$ISSUER_ADDRESS"

case "$PRICE_FEED_KIND" in
  production_sep40)
    PRODUCTION_PRICE_FEED_CONFIG="$(production_price_feed_config_json)"
    PRICE_FEED="$(deploy_contract "$PRICE_FEED_CONTRACT_NAME" "$PRICE_FEED_ARTIFACT" \
      --admin-registry "$REGISTRY" \
      --xlm-sac "$XLM_SAC" \
      --config "$PRODUCTION_PRICE_FEED_CONFIG")"
    ;;
  *)
    PRICE_FEED="$(deploy_contract "$PRICE_FEED_CONTRACT_NAME" "$PRICE_FEED_ARTIFACT" \
      --admin "$ADMIN_ADDRESS" \
      --xlm-sac "$XLM_SAC" \
      --initial-price "$INITIAL_XLM_PRICE" \
      --max-age "$PRICE_FEED_MAX_AGE")"
    ;;
esac
ACTIVE_POOL="$(deploy_contract active_pool active_pool \
  --admin-registry "$REGISTRY" --collateral-sac "$XLM_SAC")"
DEFAULT_POOL="$(deploy_contract default_pool default_pool \
  --admin-registry "$REGISTRY" --collateral-sac "$XLM_SAC")"
COLL_SURPLUS_POOL="$(deploy_contract coll_surplus_pool coll_surplus_pool \
  --admin-registry "$REGISTRY" --collateral "$XLM_SAC")"
STABILITY_POOL="$(deploy_contract stability_pool stability_pool \
  --admin-registry "$REGISTRY" --collateral "$XLM_SAC" --star-usd "$STAR_USD_SAC")"
TROVE_MANAGER="$(deploy_contract trove_manager trove_manager \
  --admin-registry "$REGISTRY" --collateral "$XLM_SAC")"
SORTED_TROVES="$(deploy_contract sorted_troves sorted_troves \
  --admin-registry "$REGISTRY")"
BORROWER_OPERATIONS="$(deploy_contract borrower_operations borrower_operations \
  --admin-registry "$REGISTRY" --collateral "$XLM_SAC" --star-usd "$STAR_USD_SAC")"
# The CLI rejects an empty argument before parsing the Soroban String. JSON
# encoding supplies a nonempty CLI argument that decodes to the exact URI.
TROVE_NFT="$(deploy_contract trove_nft trove_nft \
  --admin-registry "$REGISTRY" \
  --base-uri "$(jq -cn --arg uri "$TROVE_NFT_BASE_URI" '$uri')" \
  --name "$TROVE_NFT_NAME" \
  --symbol "$TROVE_NFT_SYMBOL")"
BRANCH_MANAGER="$(deploy_contract branch_manager branch_manager \
  --admin-registry "$REGISTRY" \
  --collateral-address "$XLM_SAC" \
  --parameters "$RISK_PARAMETERS_ARG" \
  --bootstrapping true)"
TROVE_NFT_RENDERER="$(deploy_contract trove_nft_renderer trove_nft_renderer \
  --branch-manager "$BRANCH_MANAGER")"
_COORDINATOR="$(deploy_contract branch_registration_coordinator branch_registration_coordinator \
  --registry-address "$REGISTRY")"

ACTIVE_ROLES="$(jq -cn \
  --arg bo "$BORROWER_OPERATIONS" --arg tm "$TROVE_MANAGER" \
  --arg sp "$STABILITY_POOL" --arg dp "$DEFAULT_POOL" \
  --arg bm "$BRANCH_MANAGER" --arg controller "$CONTROLLER" \
  --arg treasury "$TREASURY_ADDRESS" \
  '{borrower_operations:$bo,trove_manager:$tm,stability_pool:$sp,default_pool:$dp,branch_manager:$bm,star_usd_controller:$controller,interest_router:$treasury}')"
SP_ROLES="$(jq -cn \
  --arg ap "$ACTIVE_POOL" --arg tm "$TROVE_MANAGER" \
  --arg controller "$CONTROLLER" --arg bm "$BRANCH_MANAGER" \
  '{active_pool:$ap,trove_manager:$tm,star_usd_controller:$controller,branch_manager:$bm}')"
BRANCH_ROLES="$(jq -cn \
  --arg bo "$BORROWER_OPERATIONS" --arg tm "$TROVE_MANAGER" \
  --arg nft "$TROVE_NFT" \
  --arg ap "$ACTIVE_POOL" --arg dp "$DEFAULT_POOL" --arg price_feed "$PRICE_FEED" \
  --arg sp "$STABILITY_POOL" --arg csp "$COLL_SURPLUS_POOL" \
  --arg controller "$CONTROLLER" --arg registry "$REGISTRY" \
  --arg sorted "$SORTED_TROVES" \
  '{borrower_operations:$bo,trove_manager:$tm,trove_nft:$nft,active_pool:$ap,default_pool:$dp,price_feed:$price_feed,stability_pool:$sp,collateral_surplus_pool:$csp,star_usd_controller:$controller,collateral_registry:$registry,sorted_troves:$sorted}')"
TROVE_ROLES="$(jq -cn \
  --arg bo "$BORROWER_OPERATIONS" --arg nft "$TROVE_NFT" --arg ap "$ACTIVE_POOL" \
  --arg dp "$DEFAULT_POOL" --arg bm "$BRANCH_MANAGER" --arg sorted "$SORTED_TROVES" \
  '{borrower_operations:$bo,trove_nft:$nft,active_pool:$ap,default_pool:$dp,branch_manager:$bm,sorted_troves:$sorted}')"
TROVE_NFT_ROLES="$(jq -cn \
  --arg tm "$TROVE_MANAGER" --arg bo "$BORROWER_OPERATIONS" \
  '{trove_manager:$tm,borrower_operations:$bo}')"
BORROWER_ROLES="$(jq -cn \
  --arg tm "$TROVE_MANAGER" --arg nft "$TROVE_NFT" --arg ap "$ACTIVE_POOL" --arg dp "$DEFAULT_POOL" \
  --arg csp "$COLL_SURPLUS_POOL" --arg price_feed "$PRICE_FEED" \
  --arg bm "$BRANCH_MANAGER" --arg controller "$CONTROLLER" \
  '{trove_manager:$tm,trove_nft:$nft,active_pool:$ap,default_pool:$dp,collateral_surplus_pool:$csp,price_feed:$price_feed,branch_manager:$bm,star_usd_controller:$controller}')"

invoke_admin_step active_pool_bound "$ACTIVE_POOL" bind_roles \
  --admin "$ADMIN_ADDRESS" --roles "$ACTIVE_ROLES" \
  --stability-pool-yield-split "$(manifest_get '.risk_parameters.stability_pool_yield_split')"
invoke_admin_step default_pool_bound "$DEFAULT_POOL" bind_roles \
  --admin "$ADMIN_ADDRESS" --active-pool "$ACTIVE_POOL" --trove-manager "$TROVE_MANAGER"
invoke_admin_step coll_surplus_pool_bound "$COLL_SURPLUS_POOL" bind_roles \
  --admin "$ADMIN_ADDRESS" --trove-manager "$TROVE_MANAGER" \
  --borrower-operations "$BORROWER_OPERATIONS" --branch-manager "$BRANCH_MANAGER"
invoke_admin_step stability_pool_bound "$STABILITY_POOL" bind_roles \
  --admin "$ADMIN_ADDRESS" --value "$SP_ROLES"
invoke_admin_step sorted_troves_bound "$SORTED_TROVES" bind_trove_manager \
  --admin "$ADMIN_ADDRESS" --trove-manager "$TROVE_MANAGER"
invoke_admin_step trove_manager_bound "$TROVE_MANAGER" bind_roles \
  --admin "$ADMIN_ADDRESS" --roles "$TROVE_ROLES"
invoke_admin_step trove_nft_bound "$TROVE_NFT" bind_roles \
  --admin "$ADMIN_ADDRESS" --value "$TROVE_NFT_ROLES"
invoke_admin_step branch_manager_bound "$BRANCH_MANAGER" bind_roles \
  --admin-address "$ADMIN_ADDRESS" --value "$BRANCH_ROLES"
# The renderer check needs the BranchManager to name the Trove NFT.
invoke_admin_step trove_nft_renderer_set "$TROVE_NFT" set_renderer \
  --admin "$ADMIN_ADDRESS" --renderer "$TROVE_NFT_RENDERER"
if [[ "$PRICE_FEED_KIND" == "production_sep40" ]]; then
  invoke_admin_step price_feed_branch_bound "$PRICE_FEED" bind_branch \
    --admin "$ADMIN_ADDRESS" --branch-manager "$BRANCH_MANAGER"
fi
invoke_admin_step borrower_operations_bound "$BORROWER_OPERATIONS" bind_components \
  --admin "$ADMIN_ADDRESS" --roles "$BORROWER_ROLES"

manifest_update \
  --argjson active_roles "$ACTIVE_ROLES" \
  --argjson sp_roles "$SP_ROLES" \
  --argjson branch_roles "$BRANCH_ROLES" \
  --argjson trove_roles "$TROVE_ROLES" \
  --argjson trove_nft_roles "$TROVE_NFT_ROLES" \
  --argjson borrower_roles "$BORROWER_ROLES" \
  '.configuration = {
    active_pool_roles: $active_roles,
    stability_pool_roles: $sp_roles,
    branch_manager_roles: $branch_roles,
    trove_manager_roles: $trove_roles,
    trove_nft_roles: $trove_nft_roles,
    borrower_operations_roles: $borrower_roles
  }'

if [[ "${LUCENT_DEPLOYMENT_MODE:-testnet}" != testnet ]]; then
  configure_registry_pause_guardian
fi

log "deployment and one-time bindings completed"
log "manifest: $MANIFEST"
if [[ "${LUCENT_DEPLOYMENT_MODE:-testnet}" == testnet ]]; then
  log "next: review the manifest, run verify.sh, then run propose-branch.sh"
else
  log "next: scripts/mainnet/verify.sh, then scripts/mainnet/activate-branch.sh (add --rehearsal for local runs)"
fi
