#!/usr/bin/env bash
# Sourced by the shared deployment engine, after its ordinary helpers.

release_ttl() {
  LUCENT_ADMIN_SOURCE="$ADMIN_SOURCE" python3 "$ROOT_DIR/scripts/mainnet/ttl.py" \
    "$@" --manifest "$MANIFEST"
}

require_release_inputs() {
  require_command python3
  local name
  for name in LUCENT_RPC_URL LUCENT_NETWORK LUCENT_HORIZON_URL \
    LUCENT_ADMIN_SOURCE LUCENT_ADMIN_ADDRESS \
    LUCENT_STAR_USD_ISSUER_SOURCE LUCENT_STAR_USD_ISSUER_ADDRESS \
    LUCENT_TREASURY_ADDRESS \
    LUCENT_TROVE_NFT_NAME LUCENT_TROVE_NFT_SYMBOL; do
    require_value "$name"
  done
  # The renderer supplies the full metadata document. Normalize an omitted
  # fallback to empty and preserve it in child phases instead of using testnet's URL.
  export LUCENT_TROVE_NFT_BASE_URI="${LUCENT_TROVE_NFT_BASE_URI:-}"
  [[ -z "$LUCENT_TROVE_NFT_BASE_URI" || "$LUCENT_TROVE_NFT_BASE_URI" == https://*/ ]] || \
    die "optional NFT base URI must be HTTPS and end in /"
  release_pause_guardians >/dev/null
  [[ "$LUCENT_ADMIN_ADDRESS" != "$LUCENT_STAR_USD_ISSUER_ADDRESS" && \
     "$LUCENT_ADMIN_ADDRESS" != "$LUCENT_TREASURY_ADDRESS" && \
     "$LUCENT_STAR_USD_ISSUER_ADDRESS" != "$LUCENT_TREASURY_ADDRESS" ]] || die "admin, issuer and treasury must be distinct"
  validate_deployment_profile
  require_bootstrap_inputs
  case "$LUCENT_DEPLOYMENT_MODE" in
    mainnet)
      [[ "$NETWORK" == public ]] || die "mainnet entrypoint requires LUCENT_NETWORK=public"
      [[ "$LUCENT_RPC_URL" == https://* && "$HORIZON_URL" == https://* ]] || die "mainnet endpoints must use HTTPS"
      [[ "$(price_feed_kind)" == production_sep40 ]] || die "mainnet requires the production price feed"
      [[ "$(jq -r .profile_schema_version "$DEPLOYMENT_PROFILE")" == 2 ]] || die "mainnet requires profile schema 2"
      NETWORK_PASSPHRASE='Public Global Stellar Network ; September 2015'
      ;;
    rehearsal)
      [[ "$NETWORK" == local ]] || die "rehearsal requires LUCENT_NETWORK=local"
      for name in "$LUCENT_RPC_URL" "$HORIZON_URL"; do
        [[ "$name" =~ ^http://(127\.0\.0\.1|localhost):[0-9]+(/|$) ]] || die "rehearsal endpoints must be loopback HTTP URLs with an explicit port"
      done
      NETWORK_PASSPHRASE='Standalone Network ; February 2017'
      ;;
    *) die "unsupported deployment mode" ;;
  esac
  NETWORK_ARGS=(--rpc-url "$LUCENT_RPC_URL" --network-passphrase "$NETWORK_PASSPHRASE")
  # Every network call supplies these arguments. Ambient CLI defaults must not
  # select a different named network or override an isolated rehearsal.
  unset STELLAR_NETWORK STELLAR_RPC_URL STELLAR_NETWORK_PASSPHRASE
}

require_release_network() {
  require_release_inputs
  local rpc_network horizon_network native
  rpc_network="$(curl --fail --silent --show-error --connect-timeout 10 --max-time 30 \
    -H 'Content-Type: application/json' \
    --data '{"jsonrpc":"2.0","id":1,"method":"getNetwork"}' "$LUCENT_RPC_URL" | jq -er '.result.passphrase')"
  horizon_network="$(curl --fail --silent --show-error --connect-timeout 10 --max-time 30 \
    "$HORIZON_URL/" | jq -er '.network_passphrase')"
  [[ "$rpc_network" == "$NETWORK_PASSPHRASE" && "$horizon_network" == "$NETWORK_PASSPHRASE" ]] || die "RPC/Horizon network identity mismatch"
  if [[ "$LUCENT_DEPLOYMENT_MODE" == mainnet ]]; then
    native="$(stellar contract id asset "${NETWORK_ARGS[@]}" --asset native | tr -d '"')"
    [[ "$native" == CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA ]] || die "mainnet native XLM identity mismatch"
  fi
  if [[ -f "$MANIFEST" ]]; then
    [[ "$(manifest_get '.schema_version')" == 14 && "$(manifest_get '.network')" == "$NETWORK" ]] || die "release manifest schema/network mismatch"
    [[ "$(manifest_get '.release.flow')" == deployer-launch-v1 && \
       "$(manifest_get '.release.mode')" == "$LUCENT_DEPLOYMENT_MODE" && \
       "$(manifest_get '.release.network_passphrase')" == "$NETWORK_PASSPHRASE" ]] || die "manifest does not describe this release flow"
    require_manifest_profile_match
    require_bootstrap_plan_match
    require_release_config_match
  fi
}

require_release_config_match() {
  local expected
  expected="$(jq -cn --arg admin "$LUCENT_ADMIN_ADDRESS" \
    --arg issuer "$LUCENT_STAR_USD_ISSUER_ADDRESS" --arg treasury "$LUCENT_TREASURY_ADDRESS" \
    --arg code "${LUCENT_STAR_USD_ASSET_CODE:-starUSD}" \
    --arg uri "$LUCENT_TROVE_NFT_BASE_URI" --arg name "$LUCENT_TROVE_NFT_NAME" \
    --arg symbol "$LUCENT_TROVE_NFT_SYMBOL" \
    '{accounts:{admin:$admin,star_usd_issuer:$issuer,treasury:$treasury},
      code:$code,trove_nft:{base_uri:$uri,name:$name,symbol:$symbol}}')"
  [[ "$(jq -cS '{accounts,code:.assets.star_usd.code,trove_nft}' "$MANIFEST")" == \
     "$(printf '%s' "$expected" | jq -cS .)" ]] || die "accounts, asset code or NFT metadata differ from the recorded deployment plan"
  [[ "$(jq -cS .release.pause_guardians "$MANIFEST")" == "$(release_pause_guardians | jq -cS .)" ]] || die "pause guardians differ from the recorded deployment plan"
}

require_bootstrap_price_margin() {
  local quote price
  quote="$(view_contract "$BRANCH_MANAGER" fetch_price)"
  [[ "$(printf '%s' "$quote" | jq -r .new_failure)" == false ]] || die "bootstrap oracle reported a failure"
  price="$(printf '%s' "$quote" | jq -er '.price.price')"
  # Both token balances use 7 decimals and the price/ratio use 14 decimals.
  # Python integers avoid overflowing shell arithmetic during multiplication.
  python3 - "$LUCENT_BOOTSTRAP_COLLATERAL" "$price" "$LUCENT_BOOTSTRAP_BORROWED" \
    "$LUCENT_BOOTSTRAP_MAXIMUM_UPFRONT_FEE" "$LUCENT_BOOTSTRAP_MINIMUM_COLLATERAL_RATIO" <<'PY'
import sys
collateral, price, borrowed, maximum_fee, minimum_ratio = map(int, sys.argv[1:])
if price <= 0 or collateral * price // (borrowed + maximum_fee) < minimum_ratio:
    sys.exit("bootstrap collateral does not cover the reviewed margin at the live price and fee ceiling")
PY
}

require_bootstrap_inputs() {
  local name value
  for name in COLLATERAL BORROWED ANNUAL_RATE MAXIMUM_UPFRONT_FEE MINIMUM_COLLATERAL_RATIO; do
    name="LUCENT_BOOTSTRAP_$name"
    require_value "$name"
    value="${!name}"
    # Bounds also keep all subsequent shell additions inside signed 64-bit.
    [[ "$value" =~ ^(0|[1-9][0-9]*)$ && ${#value} -le 16 ]] || die "$name must be a canonical integer in base units"
    [[ "$value" -le 9007199254740991 ]] || die "$name exceeds the supported integer range"
  done
  local risk min_debt cap min_rate max_rate ccr
  risk="$(jq -c .risk_parameters "$DEPLOYMENT_PROFILE")"
  min_debt="$(printf '%s' "$risk" | jq -r .minimum_debt)"
  cap="$(printf '%s' "$risk" | jq -r .debt_cap)"
  min_rate="$(printf '%s' "$risk" | jq -r .minimum_annual_interest_rate)"
  max_rate="$(printf '%s' "$risk" | jq -r .maximum_annual_interest_rate)"
  ccr="$(printf '%s' "$risk" | jq -r .critical_collateral_ratio)"
  [[ "$LUCENT_BOOTSTRAP_COLLATERAL" -gt 0 && "$LUCENT_BOOTSTRAP_BORROWED" -ge "$min_debt" && \
     "$LUCENT_BOOTSTRAP_BORROWED" -le "$cap" ]] || die "bootstrap amounts violate the approved debt range"
  [[ "$LUCENT_BOOTSTRAP_ANNUAL_RATE" -ge "$min_rate" && "$LUCENT_BOOTSTRAP_ANNUAL_RATE" -le "$max_rate" ]] || die "bootstrap annual rate is outside the approved bounds"
  [[ "$LUCENT_BOOTSTRAP_MINIMUM_COLLATERAL_RATIO" -ge "$ccr" ]] || die "bootstrap safety margin must be at least CCR"
}

bootstrap_plan() {
  jq -cn --arg collateral "$LUCENT_BOOTSTRAP_COLLATERAL" --arg borrowed "$LUCENT_BOOTSTRAP_BORROWED" \
    --arg annual_rate "$LUCENT_BOOTSTRAP_ANNUAL_RATE" --arg fee "$LUCENT_BOOTSTRAP_MAXIMUM_UPFRONT_FEE" \
    --arg ratio "$LUCENT_BOOTSTRAP_MINIMUM_COLLATERAL_RATIO" \
    '{collateral:$collateral,borrowed:$borrowed,annual_rate:$annual_rate,maximum_upfront_fee:$fee,minimum_collateral_ratio:$ratio}'
}

require_bootstrap_plan_match() {
  [[ "$(jq -cS .bootstrap_plan "$MANIFEST")" == "$(bootstrap_plan | jq -cS .)" ]] || die "bootstrap inputs differ from the recorded deployment plan"
}

pin_bootstrap_plan() {
  if [[ "$(manifest_get '.bootstrap_plan')" == "" ]]; then
    manifest_update --argjson plan "$(bootstrap_plan)" '.bootstrap_plan = $plan'
  else
    require_bootstrap_plan_match
  fi
}

release_plan() {
  jq -cn --arg mode "$LUCENT_DEPLOYMENT_MODE" --arg passphrase "$NETWORK_PASSPHRASE" \
    --argjson guardians "$(release_pause_guardians)" \
    '{flow:"deployer-launch-v1",mode:$mode,network_passphrase:$passphrase,pause_guardians:$guardians}'
}

pin_release_manifest() {
  local plan
  plan="$(release_plan)"
  if [[ "$(manifest_get '.release')" == "" ]]; then
    manifest_update --argjson release "$plan" '.release = $release'
  else
    [[ "$(jq -cS .release "$MANIFEST")" == "$(printf '%s' "$plan" | jq -cS .)" ]] || die "release plan differs from the recorded deployment plan"
  fi
  pin_bootstrap_plan
}

require_release_source() {
  # Test rehearsals deliberately allow working-tree builds. Mainnet records a
  # reproducible commit; unrelated untracked user files do not change its code.
  if [[ "$LUCENT_DEPLOYMENT_MODE" == mainnet ]]; then
    git -C "$ROOT_DIR" diff --quiet && git -C "$ROOT_DIR" diff --cached --quiet || die "commit the reviewed changes before a mainnet deployment"
    [[ -z "$(git -C "$ROOT_DIR" ls-files --others --exclude-standard -- contracts scripts config)" ]] || die "release source contains untracked files; review and commit them first"
    git -C "$ROOT_DIR" ls-files --error-unmatch scripts/mainnet/*.sh "$DEPLOYMENT_PROFILE_PATH" >/dev/null || die "release scripts and profile must be tracked"
    [[ "${LUCENT_CONFIRM_MAINNET_DEPLOY:-}" == yes ]] || die "set LUCENT_CONFIRM_MAINNET_DEPLOY=yes after reviewing accounts, profile and artifacts"
  fi
}

require_release_accounts() {
  local account issuer active master
  # Fail before creating assets or transferring authority if a required account
  # is unfunded, or the issuer cannot safely be locked by this flow.
  for account in "$LUCENT_ADMIN_ADDRESS" "$LUCENT_TREASURY_ADDRESS"; do
    fetch_account "$account" >/dev/null
  done
  while IFS= read -r account; do
    fetch_account "$account" >/dev/null
  done < <(release_pause_guardians | jq -r '[.registry,.branch] | map(select(. != null)) | unique | .[]')
  issuer="$(fetch_account "$LUCENT_STAR_USD_ISSUER_ADDRESS")"
  account_has_safe_issuer_flags "$issuer" || die "issuer has unsupported authorization or clawback flags"
  active="$(account_active_signer_count "$issuer")"
  master="$(account_master_weight "$issuer" "$LUCENT_STAR_USD_ISSUER_ADDRESS")"
  if [[ "$active" == 0 && "$master" == 0 ]]; then
    [[ -f "$MANIFEST" ]] || die "a fresh deployment requires an unlocked issuer; retain the manifest to resume a locked deployment"
  else
    [[ "$active" == 1 && "$master" -gt 0 ]] || die "issuer must have only its active master signer before deployment"
  fi
}

# These variables are consumed by the sourced bootstrap-state verifier.
# shellcheck disable=SC2034
verify_release_bootstrap() {
  local ADMIN_ADDRESS
  ADMIN_ADDRESS="$(manifest_get '.accounts.admin')"
  TROVE_MANAGER="$(contract_address trove_manager)"
  TROVE_NFT="$(contract_address trove_nft)"
  BRANCH_MANAGER="$(contract_address branch_manager)"
  TROVE_ID="$(manifest_get '.bootstrap.trove_id')"
  [[ "$TROVE_ID" == 1 ]] || die "missing first-trove record"
  COLLATERAL="$LUCENT_BOOTSTRAP_COLLATERAL"
  BORROWED="$LUCENT_BOOTSTRAP_BORROWED"
  ANNUAL_RATE="$LUCENT_BOOTSTRAP_ANNUAL_RATE"
  MAXIMUM_UPFRONT_FEE="$LUCENT_BOOTSTRAP_MAXIMUM_UPFRONT_FEE"
  MINIMUM_COLLATERAL_RATIO="$LUCENT_BOOTSTRAP_MINIMUM_COLLATERAL_RATIO"
  EXPECTED_RECORDED_DEBT="$(manifest_get '.bootstrap.recorded_debt_base_units')"
  [[ -n "$EXPECTED_RECORDED_DEBT" ]] || die "missing verified bootstrap debt"
  [[ "$(view_contract "$TROVE_MANAGER" active_count | jq -r .)" == 1 ]] || die "expected exactly the initial trove before launch"
  # shellcheck source=scripts/testnet/bootstrap-state.sh
  source "$SCRIPT_DIR/bootstrap-state.sh"
  verify_bootstrap_trove
}

source "$ROOT_DIR/scripts/mainnet/recovery.sh"
source "$ROOT_DIR/scripts/mainnet/governance.sh"
