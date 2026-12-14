#!/usr/bin/env bash

# Shared helpers for Lucent's testnet deployment runbook. This file is sourced
# by the executable scripts; it intentionally never reads or prints secret
# keys. Use Stellar CLI identity aliases or hardware-wallet configuration.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"

if [[ -n "${LUCENT_ENV_FILE:-}" ]]; then
  # shellcheck disable=SC1090
  source "$LUCENT_ENV_FILE"
fi

NETWORK="${LUCENT_NETWORK:-testnet}"
MANIFEST="${LUCENT_MANIFEST:-$ROOT_DIR/deployments/testnet-xlm.json}"
DEPLOYMENT_PROFILE="${LUCENT_DEPLOYMENT_PROFILE:-$ROOT_DIR/config/branches/testnet-xlm.json}"
ADMIN_SOURCE="${LUCENT_ADMIN_SOURCE:-}"
HORIZON_URL="${LUCENT_HORIZON_URL:-https://horizon-testnet.stellar.org}"
HORIZON_URL="${HORIZON_URL%/}"
NETWORK_ARGS=(--network "$NETWORK")
if [[ "$MANIFEST" != /* ]]; then
  MANIFEST="$ROOT_DIR/$MANIFEST"
fi
if [[ "$DEPLOYMENT_PROFILE" != /* ]]; then
  DEPLOYMENT_PROFILE="$ROOT_DIR/$DEPLOYMENT_PROFILE"
fi

die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

log() {
  printf '==> %s\n' "$*" >&2
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || die "required command not found: $1"
}

require_value() {
  local name="$1"
  [[ -n "${!name:-}" ]] || die "$name is required"
}

require_deployment_network() {
  if [[ "${LUCENT_DEPLOYMENT_MODE:-testnet}" == "testnet" ]]; then
    require_testnet
  else
    require_release_network
  fi
}

require_testnet() {
  [[ "$NETWORK" == "testnet" ]] || die \
    "the mock oracle runbook is testnet-only (got LUCENT_NETWORK=$NETWORK)"
}

deployment_profile_repo_path() {
  local profile_dir canonical
  [[ -f "$DEPLOYMENT_PROFILE" ]] || die \
    "deployment profile not found: $DEPLOYMENT_PROFILE"
  profile_dir="$(cd -P "$(dirname "$DEPLOYMENT_PROFILE")" && pwd)"
  canonical="$profile_dir/$(basename "$DEPLOYMENT_PROFILE")"
  case "$canonical" in
    "$ROOT_DIR"/*) printf '%s\n' "${canonical#"$ROOT_DIR"/}" ;;
    *) die "deployment profile must be a version-controlled file under $ROOT_DIR" ;;
  esac
}

validate_deployment_profile() {
  local expected_risk_keys
  [[ -f "$DEPLOYMENT_PROFILE" ]] || die \
    "deployment profile not found: $DEPLOYMENT_PROFILE"
  jq -e . "$DEPLOYMENT_PROFILE" >/dev/null || die \
    "deployment profile is not valid JSON: $DEPLOYMENT_PROFILE"

  expected_risk_keys='[
    "batch_collateral_ratio_buffer",
    "collateral_gas_comp_cap",
    "collateral_gas_comp_divisor",
    "critical_collateral_ratio",
    "debt_cap",
    "liquidation_penalty_redist",
    "liquidation_penalty_sp",
    "maximum_annual_batch_fee",
    "maximum_annual_interest_rate",
    "minimum_annual_interest_rate",
    "minimum_collateral_ratio",
    "minimum_debt",
    "minimum_rate_change_period",
    "minimum_stability_pool_balance",
    "rate_change_cooldown",
    "redemption_fee_floor",
    "shutdown_collateral_ratio",
    "stability_pool_yield_split",
    "upfront_interest_period",
    "urgent_redemption_bonus"
  ]'

  # Top-level shape and risk parameters (price-feed stanza validated separately).
  jq -e \
    --arg network "$NETWORK" \
    --argjson expected_risk_keys "$expected_risk_keys" \
    '
      def integer: type == "number" and floor == .;
      keys == [
        "collateral",
        "name",
        "network",
        "price_feed",
        "profile_schema_version",
        "risk_parameters"
      ]
      and (.profile_schema_version == 1 or .profile_schema_version == 2)
      and (.name | type == "string" and length > 0)
      and .network == $network
      and .collateral == "native_xlm"
      and (.risk_parameters | keys == $expected_risk_keys)
      # JSON numbers above 2^53 are not portable across parsers. A future
      # profile needing larger amounts must introduce a string-valued schema.
      and ([.risk_parameters[]] | all(integer and . >= 0 and . <= 9007199254740991))
      and (.risk_parameters as $r |
        $r.shutdown_collateral_ratio >= 100000000000000
        and $r.shutdown_collateral_ratio <= $r.minimum_collateral_ratio
        and $r.minimum_collateral_ratio > 100000000000000
        and $r.minimum_collateral_ratio < $r.critical_collateral_ratio
        and $r.critical_collateral_ratio < 200000000000000
        and $r.batch_collateral_ratio_buffer >= 0
        and ($r.minimum_collateral_ratio + $r.batch_collateral_ratio_buffer) < 200000000000000
        and $r.minimum_debt > 0
        and $r.debt_cap >= $r.minimum_debt
        and $r.minimum_annual_interest_rate >= 0
        and $r.minimum_annual_interest_rate <= $r.maximum_annual_interest_rate
        # Borrowing APR is capped at 250%; management fees remain capped at 100%.
        and $r.maximum_annual_interest_rate <= 250000000000000
        and $r.maximum_annual_batch_fee >= 0
        and $r.maximum_annual_batch_fee <= 100000000000000
        and $r.minimum_rate_change_period > 0
        and $r.rate_change_cooldown >= $r.minimum_rate_change_period
        and $r.upfront_interest_period > 0
        and $r.upfront_interest_period <= 31536000
        and $r.stability_pool_yield_split >= 0
        and $r.stability_pool_yield_split <= 100000000000000
        and $r.liquidation_penalty_sp >= 0
        and $r.liquidation_penalty_sp <= 50000000000000
        and $r.liquidation_penalty_redist >= 0
        and $r.liquidation_penalty_redist <= 50000000000000
        and $r.collateral_gas_comp_divisor == 200
        and $r.collateral_gas_comp_cap > 0
        and $r.minimum_stability_pool_balance > 0
        and $r.minimum_stability_pool_balance <= $r.minimum_debt
        and $r.urgent_redemption_bonus >= 0
        and $r.urgent_redemption_bonus <= 10000000000000
        and $r.redemption_fee_floor >= 0
        and $r.redemption_fee_floor <= 100000000000000
      )
    ' "$DEPLOYMENT_PROFILE" >/dev/null || die \
      "deployment profile failed schema or risk validation: $DEPLOYMENT_PROFILE"

  validate_price_feed_stanza
}

# Price-feed stanza: mock (testnet default) or one-/two-source production SEP-40 adapter.
price_feed_kind() {
  jq -r '.price_feed.kind // "mock"' "$DEPLOYMENT_PROFILE"
}

validate_price_feed_stanza() {
  local kind
  kind="$(price_feed_kind)"
  case "$kind" in
    mock|test_oracle|"")
      jq -e '
        def decimal_lte($maximum):
          length < ($maximum | length)
          or (length == ($maximum | length) and . <= $maximum);
        (.price_feed | keys - ["kind"] | sort) == ["initial_price", "max_age"]
        and (.price_feed.initial_price | type == "string" and test("^[1-9][0-9]*$"))
        and (.price_feed.max_age | type == "string" and test("^[1-9][0-9]*$"))
        and (.price_feed.initial_price | decimal_lte("100000000000000000000"))
        and ((.price_feed.max_age | tonumber) <= 2592000)
      ' "$DEPLOYMENT_PROFILE" >/dev/null || die \
        "mock price-feed stanza failed validation (need initial_price + max_age): $DEPLOYMENT_PROFILE"
      ;;
    production_sep40)
      # Reuse the dedicated structural validator (requires real C-strkeys).
      "$SCRIPT_DIR/validate-production-price-feed-profile.sh" "$DEPLOYMENT_PROFILE" >/dev/null || die \
        "production_sep40 price-feed stanza failed validation: $DEPLOYMENT_PROFILE"
      ;;
    *)
      die "unsupported price_feed.kind '$kind' (use mock/test_oracle or production_sep40)"
      ;;
  esac
}

# Build XlmUsdPriceFeed constructor config JSON for Stellar CLI.
production_price_feed_config_json() {
  jq -c '
    def source($s):
      {
        oracle: $s.oracle,
        expected_base: { Other: "USD" },
        query_asset: $s.query_asset,
        decimals: ($s.decimals | tonumber)
      } + (if $s.max_age == null then {} else {max_age: ($s.max_age | tonumber)} end);
    {
      primary: source(.price_feed.primary),
      source_policy: (
        if .price_feed.secondary == null then "Single"
        else {
          Dual: (if .profile_schema_version == 1 then
            {secondary: source(.price_feed.secondary),
             max_deviation: (.price_feed.max_deviation | tonumber | tostring)}
            else source(.price_feed.secondary) end)
        }
        end
      )
    } + (if .profile_schema_version == 1 then {source_max_age: (.price_feed.source_max_age | tonumber)} else {} end)
  ' "$DEPLOYMENT_PROFILE"
}

resolve_address() {
  local source="$1"
  local override="${2:-}"
  if [[ -n "$override" ]]; then
    if [[ "${LUCENT_DEPLOYMENT_MODE:-testnet}" != "testnet" ]]; then
      [[ "$(stellar keys public-key "$source")" == "$override" ]] || die "signer alias does not match the configured address"
    fi
    printf '%s\n' "$override"
  else
    stellar keys public-key "$source"
  fi
}

require_account_address() {
  [[ "$2" =~ ^G[A-Z2-7]{55}$ ]] || die "$1 must resolve to a Stellar G... account"
}

require_contract_address() {
  [[ "$2" =~ ^C[A-Z2-7]{55}$ ]] || die "$1 did not return a Stellar C... contract address"
}

fetch_account() {
  local address="$1"
  require_account_address account "$address"
  curl \
    --fail \
    --silent \
    --show-error \
    --retry 3 \
    --connect-timeout 10 \
    --max-time 30 \
    "$HORIZON_URL/accounts/$address"
}

account_master_weight() {
  local account_json="$1"
  local address="$2"
  printf '%s' "$account_json" | jq -r \
    --arg address "$address" \
    '[.signers[] | select(.key == $address)][0].weight // 0'
}

account_active_signer_count() {
  local account_json="$1"
  printf '%s' "$account_json" | jq -r \
    '[.signers[] | select(.weight > 0)] | length'
}

account_has_safe_issuer_flags() {
  local account_json="$1"
  printf '%s' "$account_json" | jq -e \
    '.flags.auth_required == false and
     .flags.auth_revocable == false and
     .flags.auth_clawback_enabled == false' >/dev/null
}

account_is_locked() {
  local address="$1"
  local account_json active_signers master_weight
  account_json="$(fetch_account "$address")" || return 1
  active_signers="$(account_active_signer_count "$account_json")"
  master_weight="$(account_master_weight "$account_json" "$address")"
  [[ "$active_signers" == "0" && "$master_weight" == "0" ]]
}

require_safe_issuer_flags() {
  local label="$1"
  local address="$2"
  local account_json flags
  account_json="$(fetch_account "$address")"
  if ! account_has_safe_issuer_flags "$account_json"; then
    flags="$(printf '%s' "$account_json" | jq -c '.flags')"
    die "$label has unsupported authorization or clawback flags: $flags"
  fi
}

require_account_locked() {
  local label="$1"
  local address="$2"
  local account_json active_signers master_weight
  account_json="$(fetch_account "$address")"
  active_signers="$(account_active_signer_count "$account_json")"
  master_weight="$(account_master_weight "$account_json" "$address")"
  [[ "$active_signers" == "0" && "$master_weight" == "0" ]] || die \
    "$label is not locked: master weight=$master_weight, active signers=$active_signers"
}

trustline_exists() {
  local account="$1"
  local asset="$2"
  stellar ledger entry fetch trustline \
    --quiet \
    "${NETWORK_ARGS[@]}" \
    --account "$account" \
    --asset "$asset" | jq -e '.entries | length == 1' >/dev/null
}

require_trustline() {
  local label="$1"
  local account="$2"
  local asset="$3"
  trustline_exists "$account" "$asset" || die "$label trustline is missing"
}

# Stellar CLI 27 encodes i128 values inside user-defined JSON types as decimal
# strings. Keep the manifest's human-readable risk values numeric, and convert
# only at the CLI boundary.
risk_parameters_for_cli() {
  jq -c '
    (.minimum_collateral_ratio,
     .critical_collateral_ratio,
     .shutdown_collateral_ratio,
     .batch_collateral_ratio_buffer,
     .minimum_debt,
     .debt_cap,
     .minimum_annual_interest_rate,
     .maximum_annual_interest_rate,
     .maximum_annual_batch_fee,
     .stability_pool_yield_split,
     .liquidation_penalty_sp,
     .liquidation_penalty_redist,
     .collateral_gas_comp_divisor,
     .collateral_gas_comp_cap,
     .minimum_stability_pool_balance,
     .urgent_redemption_bonus,
     .redemption_fee_floor) |= tostring'
}

wasm_path() {
  printf '%s/target/wasm32v1-none/release/%s.wasm\n' "$ROOT_DIR" "$1"
}

wasm_hash() {
  sha256sum "$1" | awk '{print $1}'
}

manifest_get() {
  jq -r "$1 // empty" "$MANIFEST"
}

require_manifest_profile_match() {
  local expected_path expected_hash expected_name expected_price_feed expected_risk
  validate_deployment_profile
  expected_path="$(deployment_profile_repo_path)"
  expected_hash="$(wasm_hash "$DEPLOYMENT_PROFILE")"
  expected_name="$(jq -r '.name' "$DEPLOYMENT_PROFILE")"
  expected_price_feed="$(jq -cS '.price_feed' "$DEPLOYMENT_PROFILE")"
  expected_risk="$(jq -cS '.risk_parameters' "$DEPLOYMENT_PROFILE")"

  [[ "$(manifest_get '.deployment')" == "$expected_name" ]] || die \
    "manifest deployment name differs from the reviewed profile"
  [[ "$(manifest_get '.source.deployment_profile.path')" == "$expected_path" ]] || die \
    "manifest deployment profile path mismatch"
  [[ "$(manifest_get '.source.deployment_profile.sha256')" == "$expected_hash" ]] || die \
    "manifest deployment profile hash mismatch"
  [[ "$(jq -cS '.price_feed' "$MANIFEST")" == "$expected_price_feed" ]] || die \
    "manifest price-feed configuration differs from the reviewed profile"
  [[ "$(jq -cS '.risk_parameters' "$MANIFEST")" == "$expected_risk" ]] || die \
    "manifest risk parameters differ from the reviewed profile"
}

manifest_update() {
  local temp
  temp="$(mktemp "${MANIFEST}.tmp.XXXXXX")"
  jq "$@" "$MANIFEST" >"$temp" || { rm -f "$temp"; return 1; }
  mv "$temp" "$MANIFEST"
}

step_done() {
  [[ "$(manifest_get ".steps.$1")" == "true" ]]
}

mark_step() {
  manifest_update --arg step "$1" '.steps[$step] = true'
}

contract_address() {
  manifest_get ".contracts.$1.address"
}

record_contract() {
  local name="$1"
  local address="$2"
  local wasm="$3"
  local salt="$4"
  local hash
  hash="$(wasm_hash "$wasm")"
  manifest_update \
    --arg name "$name" \
    --arg address "$address" \
    --arg wasm "${wasm#"$ROOT_DIR"/}" \
    --arg hash "$hash" \
    --arg salt "$salt" \
    '.contracts[$name] = {address: $address, wasm: $wasm, wasm_hash: $hash, salt: $salt}'
}

deploy_contract() {
  local name="$1"
  local artifact="$2"
  shift 2

  local wasm existing recorded_hash current_hash address fingerprint salt expected temp
  wasm="$(wasm_path "$artifact")"
  [[ -f "$wasm" ]] || die "missing optimized Wasm: $wasm"
  current_hash="$(wasm_hash "$wasm")"
  fingerprint="$(jq -cS '{network,accounts,assets,price_feed,trove_nft,risk_parameters,initial_collaterals}' "$MANIFEST" | sha256sum | awk '{print $1}')"
  salt="$(printf 'lucent:%s:%s:%s' "$name" "$current_hash" "$fingerprint" | sha256sum | awk '{print $1}')"
  expected="$(stellar contract id wasm \
    "${NETWORK_ARGS[@]}" --source-account "$ADMIN_ADDRESS" --salt "$salt")"
  expected="${expected//\"/}"
  require_contract_address "$name expected address" "$expected"
  existing="$(contract_address "$name")"

  if [[ -n "$existing" ]]; then
    recorded_hash="$(manifest_get ".contracts.$name.wasm_hash")"
    [[ "$recorded_hash" == "$current_hash" ]] || die \
      "$name already exists in the manifest with a different Wasm hash"
    [[ "$existing" == "$expected" ]] || die \
      "$name manifest address differs from its deterministic deployment address"
    log "reusing $name at $existing"
    printf '%s\n' "$existing"
    return
  fi

  # If the network transaction succeeded but the local process stopped before
  # recording it, recover the deterministic address only after byte-for-byte
  # Wasm verification. Configuration is checked by verify.sh.
  temp="$(mktemp)"
  if stellar contract fetch \
    --quiet "${NETWORK_ARGS[@]}" --id "$expected" --out-file "$temp" 2>/dev/null; then
    [[ "$(wasm_hash "$temp")" == "$current_hash" ]] || die \
      "$name deterministic address already contains different Wasm"
    rm -f "$temp"
    record_contract "$name" "$expected" "$wasm" "$salt" || die "cannot record $name recovery"
    log "recovered previously deployed $name at $expected"
    printf '%s\n' "$expected"
    return
  fi
  rm -f "$temp"

  log "deploying $name"
  address="$(stellar contract deploy \
    --quiet \
    "${NETWORK_ARGS[@]}" \
    --source-account "$ADMIN_SOURCE" \
    --wasm "$wasm" \
    --salt "$salt" \
    -- "$@")" || die "$name deployment transaction failed"
  address="${address//\"/}"
  address="${address//$'\n'/}"
  require_contract_address "$name" "$address"
  [[ "$address" == "$expected" ]] || die "$name returned an unexpected deployment address"
  record_contract "$name" "$address" "$wasm" "$salt" || die "cannot record $name deployment"
  printf '%s\n' "$address"
}

invoke_as() {
  local source="$1"
  local contract="$2"
  shift 2
  stellar contract invoke \
    --quiet \
    --no-cache \
    "${NETWORK_ARGS[@]}" \
    --source-account "$source" \
    --id "$contract" \
    --send=yes \
    -- "$@"
}

invoke_admin_step() {
  local step="$1"
  local contract="$2"
  shift 2
  if step_done "$step"; then
    log "step already complete: $step"
    return
  fi
  invoke_as "$ADMIN_SOURCE" "$contract" "$@" >/dev/null
  mark_step "$step"
}

view_contract() {
  local contract="$1"
  shift
  require_value ADMIN_SOURCE
  local attempt output errors details
  errors="$(mktemp)"
  for attempt in 1 2 3; do
    if output="$(stellar contract invoke \
      --no-cache \
      "${NETWORK_ARGS[@]}" \
      --source-account "$ADMIN_SOURCE" \
      --id "$contract" \
      --send=no \
      -- "$@" 2>"$errors")"; then
      rm -f "$errors"
      printf '%s\n' "$output"
      return 0
    fi
    details="$(cat "$errors")"
    # A contract rejection is deterministic; transport/read failures can be
    # retried because --send=no never submits the simulated invocation.
    [[ "$details" == *HostError* ]] && break
    if [[ "$attempt" -lt 3 ]]; then sleep 1; fi
  done
  cat "$errors" >&2
  rm -f "$errors"
  return 1
}

require_common_tools() {
  require_command python3
  require_command stellar
  require_command jq
  require_command sha256sum
  require_command curl
  require_command rustc
  require_command cargo
}

# Mainnet and local rehearsal entrypoints opt into stricter release checks.
if [[ "${LUCENT_DEPLOYMENT_MODE:-testnet}" != "testnet" ]]; then
  source "$ROOT_DIR/scripts/mainnet/common.sh"
fi
