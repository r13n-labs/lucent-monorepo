#!/usr/bin/env bash
# Deploy and bootstrap a full Lucent XLM branch on a local Quickstart network.
# Writes e2e/.local/deployment.json for the JS e2e suite.
#
# Prerequisites:
#   - docker compose -f e2e/docker-compose.yml up -d
#   - e2e/scripts/wait-for-rpc.sh
#   - stellar CLI 27.x, rustc/cargo, jq
#
# Unlike scripts/testnet/deploy.sh this path:
#   - targets the local network only
#   - skips irreversible issuer lock by default
#   - skips human confirmation gates
#   - allows a dirty worktree

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
E2E_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ROOT_DIR="$(cd "$E2E_DIR/.." && pwd)"

export PATH="${HOME}/.cargo/bin:${PATH}"

LOCAL_DIR="${E2E_LOCAL_DIR:-$E2E_DIR/.local}"
KEYS_DIR="$LOCAL_DIR/keys"
MANIFEST="$LOCAL_DIR/manifest.json"
DEPLOYMENT_OUT="$LOCAL_DIR/deployment.json"
# Prefer the built-in `local` network alias when present (Quickstart defaults).
NETWORK_NAME="${E2E_STELLAR_NETWORK_NAME:-local}"
RPC_URL="${E2E_RPC_URL:-http://localhost:8000/soroban/rpc}"
HORIZON_URL="${E2E_HORIZON_URL:-http://localhost:8000}"
FRIENDBOT_URL="${E2E_FRIENDBOT_URL:-http://localhost:8000/friendbot}"
PASSPHRASE="${E2E_NETWORK_PASSPHRASE:-Standalone Network ; February 2017}"
ASSET_CODE="${E2E_STAR_USD_ASSET_CODE:-starUSD}"
PROFILE="$ROOT_DIR/config/branches/testnet-xlm.json"
TROVE_NFT_BASE_URI="${E2E_TROVE_NFT_BASE_URI:-https://local.lucent.money/troves/xlm/}"
TROVE_NFT_NAME="${E2E_TROVE_NFT_NAME:-Lucent XLM Trove}"
TROVE_NFT_SYMBOL="${E2E_TROVE_NFT_SYMBOL:-LUCENTXLM}"

die() { printf 'error: %s\n' "$*" >&2; exit 1; }
log() { printf '==> %s\n' "$*" >&2; }

require_command() {
  command -v "$1" >/dev/null 2>&1 || die "required command not found: $1"
}

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

wasm_path() {
  printf '%s/target/wasm32v1-none/release/%s.wasm\n' "$ROOT_DIR" "$1"
}

require_command stellar
require_command jq
require_command curl
require_command rustc
require_command cargo

[[ -f "$PROFILE" ]] || die "deployment profile missing: $PROFILE"
mkdir -p "$KEYS_DIR"

if [[ "${E2E_REUSE_LOCAL:-0}" == "1" || "${E2E_RESUME:-0}" == "1" ]]; then
  if [[ -f "$DEPLOYMENT_OUT" ]]; then
    log "WARNING: reusing $LOCAL_DIR (E2E_REUSE_LOCAL/E2E_RESUME). This is opt-in developer acceleration, not assurance evidence."
    log "skipping fresh deploy; deployment: $DEPLOYMENT_OUT"
    exit 0
  fi
else
  # Fresh bootstrap is the default. Do not inherit a previous manifest.
  rm -f "$MANIFEST"
fi

# --- Network config ----------------------------------------------------------
# CLI 27 `network add` only accepts rpc-url + passphrase (no horizon-url flag).
if ! stellar network ls 2>/dev/null | grep -qx "$NETWORK_NAME"; then
  log "adding stellar network $NETWORK_NAME"
  stellar network add "$NETWORK_NAME" \
    --rpc-url "$RPC_URL" \
    --network-passphrase "$PASSPHRASE"
fi
export STELLAR_NETWORK="$NETWORK_NAME"
export STELLAR_RPC_URL="$RPC_URL"
export STELLAR_NETWORK_PASSPHRASE="$PASSPHRASE"
NETWORK="$NETWORK_NAME"

# --- Identities --------------------------------------------------------------
# Persist secrets under e2e/.local/keys so JS tests and CLI share the same keys.
ensure_identity() {
  local role="$1"
  local secret_file="$KEYS_DIR/${role}.secret"
  local pub_file="$KEYS_DIR/${role}.public"
  local identity="e2e-${role}"

  if stellar keys ls 2>/dev/null | grep -qx "$identity"; then
    :
  elif [[ -f "$secret_file" ]]; then
    log "importing identity $identity from $secret_file"
    # Promptless import via stdin for --secret-key
    stellar keys add "$identity" --secret-key --overwrite <"$secret_file"
  else
    log "generating identity $identity"
    stellar keys generate "$identity" --overwrite
  fi

  local pub secret
  pub="$(stellar keys public-key "$identity")"
  secret="$(stellar keys secret "$identity")"
  printf '%s\n' "$secret" >"$secret_file"
  printf '%s\n' "$pub" >"$pub_file"
  chmod 600 "$secret_file" "$pub_file" 2>/dev/null || true
  printf '%s\n' "$identity"
}

fund() {
  local address="$1"
  local tries=0
  until curl -sf "${HORIZON_URL}/accounts/${address}" >/dev/null 2>&1; do
    curl -sf "${FRIENDBOT_URL}?addr=${address}" >/dev/null 2>&1 || true
    tries=$((tries + 1))
    if (( tries > 30 )); then
      die "failed to fund $address via friendbot"
    fi
    sleep 1
  done
}

ADMIN_SOURCE="$(ensure_identity admin)"
ISSUER_SOURCE="$(ensure_identity issuer)"
TREASURY_SOURCE="$(ensure_identity treasury)"
BORROWER_A_SOURCE="$(ensure_identity borrower_a)"
BORROWER_B_SOURCE="$(ensure_identity borrower_b)"
BORROWER_C_SOURCE="$(ensure_identity borrower_c)"

ADMIN_ADDRESS="$(stellar keys public-key "$ADMIN_SOURCE")"
ISSUER_ADDRESS="$(stellar keys public-key "$ISSUER_SOURCE")"
TREASURY_ADDRESS="$(stellar keys public-key "$TREASURY_SOURCE")"
BORROWER_A_ADDRESS="$(stellar keys public-key "$BORROWER_A_SOURCE")"
BORROWER_B_ADDRESS="$(stellar keys public-key "$BORROWER_B_SOURCE")"
BORROWER_C_ADDRESS="$(stellar keys public-key "$BORROWER_C_SOURCE")"

log "funding accounts"
for addr in "$ADMIN_ADDRESS" "$ISSUER_ADDRESS" "$TREASURY_ADDRESS" \
  "$BORROWER_A_ADDRESS" "$BORROWER_B_ADDRESS" "$BORROWER_C_ADDRESS"; do
  fund "$addr"
done

# --- Build -------------------------------------------------------------------
if [[ "${E2E_SKIP_BUILD:-0}" != "1" ]]; then
  log "building optimized Wasm artifacts"
  (cd "$ROOT_DIR" && stellar contract build --manifest-path Cargo.toml --locked --optimize)
fi

for artifact in \
  collateral_registry star_usd_controller xlm_usd_test_oracle active_pool \
  default_pool coll_surplus_pool stability_pool trove_manager sorted_troves \
  borrower_operations trove_nft trove_nft_renderer branch_manager \
  branch_registration_coordinator; do
  [[ -f "$(wasm_path "$artifact")" ]] || die "missing Wasm: $(wasm_path "$artifact")"
done

RISK_PARAMETERS="$(jq -c '.risk_parameters' "$PROFILE")"
RISK_PARAMETERS_ARG="$(printf '%s' "$RISK_PARAMETERS" | jq -c '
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
   .redemption_fee_floor) |= tostring')"
INITIAL_XLM_PRICE="$(jq -r '.price_feed.initial_price' "$PROFILE")"
PRICE_FEED_MAX_AGE="$(jq -r '.price_feed.max_age' "$PROFILE")"

# Local Quickstart does not pre-create the native XLM SAC; deploy it first.
log "ensuring native XLM SAC is deployed"
if ! stellar contract invoke \
  --quiet --no-cache --network "$NETWORK" --source-account "$ADMIN_SOURCE" \
  --id "$(stellar contract id asset --network "$NETWORK" --asset native | tr -d '"')" \
  --send=no -- decimals >/dev/null 2>&1; then
  stellar contract asset deploy \
    --quiet \
    --network "$NETWORK" \
    --source-account "$ADMIN_SOURCE" \
    --asset native >/dev/null
fi
XLM_SAC="$(stellar contract id asset --network "$NETWORK" --asset native)"
XLM_SAC="${XLM_SAC//\"/}"
[[ -n "$XLM_SAC" ]] || die "failed to resolve native XLM SAC"
STAR_USD_ASSET="$ASSET_CODE:$ISSUER_ADDRESS"

# Fresh local manifest each full bootstrap unless E2E_RESUME=1
if [[ "${E2E_RESUME:-0}" != "1" ]]; then
  rm -f "$MANIFEST"
fi

if [[ ! -f "$MANIFEST" ]]; then
  jq -n \
    --arg admin "$ADMIN_ADDRESS" \
    --arg issuer "$ISSUER_ADDRESS" \
    --arg treasury "$TREASURY_ADDRESS" \
    --arg borrower_a "$BORROWER_A_ADDRESS" \
    --arg borrower_b "$BORROWER_B_ADDRESS" \
    --arg borrower_c "$BORROWER_C_ADDRESS" \
    --arg xlm "$XLM_SAC" \
    --arg asset "$STAR_USD_ASSET" \
    --arg code "$ASSET_CODE" \
    --argjson risk "$RISK_PARAMETERS" \
    '{
      schema_version: 10,
      network: "local",
      accounts: {
        admin: $admin,
        star_usd_issuer: $issuer,
        treasury: $treasury,
        borrower_a: $borrower_a,
        borrower_b: $borrower_b,
        borrower_c: $borrower_c
      },
      assets: {
        native_xlm_sac: $xlm,
        star_usd: {code: $code, classic_asset: $asset, sac: null}
      },
      risk_parameters: $risk,
      contracts: {},
      steps: {}
    }' >"$MANIFEST"
fi

manifest_get() { jq -r "$1 // empty" "$MANIFEST"; }
manifest_update() {
  local temp
  temp="$(mktemp "${MANIFEST}.tmp.XXXXXX")"
  jq "$@" "$MANIFEST" >"$temp"
  mv "$temp" "$MANIFEST"
}
step_done() { [[ "$(manifest_get ".steps.$1")" == "true" ]]; }
mark_step() { manifest_update --arg step "$1" '.steps[$step] = true'; }
contract_address() { manifest_get ".contracts.$1.address"; }

record_contract() {
  local name="$1" address="$2" wasm="$3" salt="$4"
  manifest_update \
    --arg name "$name" \
    --arg address "$address" \
    --arg wasm "${wasm#"$ROOT_DIR"/}" \
    --arg hash "$(sha256_file "$wasm")" \
    --arg salt "$salt" \
    '.contracts[$name] = {address:$address,wasm:$wasm,wasm_hash:$hash,salt:$salt}'
}

deploy_contract() {
  local name="$1" artifact="$2"
  shift 2
  local wasm address salt fingerprint expected existing
  wasm="$(wasm_path "$artifact")"
  fingerprint="$(jq -cS '{network,accounts,assets,risk_parameters}' "$MANIFEST" | { sha256sum 2>/dev/null || shasum -a 256; } | awk '{print $1}')"
  salt="$(printf 'lucent-e2e:%s:%s:%s' "$name" "$(sha256_file "$wasm")" "$fingerprint" | { sha256sum 2>/dev/null || shasum -a 256; } | awk '{print $1}')"
  expected="$(stellar contract id wasm --network "$NETWORK" --source-account "$ADMIN_ADDRESS" --salt "$salt")"
  expected="${expected//\"/}"
  existing="$(contract_address "$name")"
  if [[ -n "$existing" ]]; then
    log "reusing $name at $existing"
    printf '%s\n' "$existing"
    return
  fi
  log "deploying $name"
  local deploy_err
  deploy_err="$(mktemp)"
  if ! address="$(stellar contract deploy \
    --quiet \
    --network "$NETWORK" \
    --source-account "$ADMIN_SOURCE" \
    --wasm "$wasm" \
    --salt "$salt" \
    -- "$@" 2>"$deploy_err")"; then
    cat "$deploy_err" >&2
    rm -f "$deploy_err"
    die "failed to deploy $name"
  fi
  rm -f "$deploy_err"
  address="${address//\"/}"
  address="${address//$'\n'/}"
  address="$(printf '%s' "$address" | tr -d '[:space:]')"
  [[ "$address" =~ ^C[A-Z2-7]{55}$ ]] || die "deploy $name returned invalid address: [$address]"
  record_contract "$name" "$address" "$wasm" "$salt"
  printf '%s\n' "$address"
}

invoke_as() {
  local source="$1" contract="$2"
  shift 2
  stellar contract invoke \
    --quiet --no-cache \
    --network "$NETWORK" \
    --source-account "$source" \
    --id "$contract" \
    --send=yes \
    -- "$@"
}

view_contract() {
  local contract="$1"
  shift
  stellar contract invoke \
    --quiet --no-cache \
    --network "$NETWORK" \
    --source-account "$ADMIN_SOURCE" \
    --id "$contract" \
    --send=no \
    -- "$@"
}

invoke_admin_step() {
  local step="$1" contract="$2"
  shift 2
  if step_done "$step"; then
    log "step already complete: $step"
    return
  fi
  invoke_as "$ADMIN_SOURCE" "$contract" "$@" >/dev/null
  mark_step "$step"
}

# --- starUSD SAC -------------------------------------------------------------
STAR_USD_SAC="$(manifest_get '.assets.star_usd.sac')"
if [[ -z "$STAR_USD_SAC" ]]; then
  log "deploying starUSD SAC"
  STAR_USD_SAC="$(stellar contract asset deploy \
    --quiet \
    --network "$NETWORK" \
    --source-account "$ISSUER_SOURCE" \
    --asset "$STAR_USD_ASSET")"
  STAR_USD_SAC="${STAR_USD_SAC//\"/}"
  STAR_USD_SAC="${STAR_USD_SAC//$'\n'/}"
  manifest_update --arg sac "$STAR_USD_SAC" '.assets.star_usd.sac = $sac'
else
  log "reusing starUSD SAC $STAR_USD_SAC"
fi

for source in "$TREASURY_SOURCE" "$ADMIN_SOURCE" "$BORROWER_A_SOURCE" "$BORROWER_B_SOURCE"; do
  log "ensuring starUSD trustline for $source"
  stellar tx new change-trust \
    --quiet \
    --network "$NETWORK" \
    --source-account "$source" \
    --line "$STAR_USD_ASSET" >/dev/null 2>&1 || true
done

# --- Deploy contracts --------------------------------------------------------
INITIAL_COLLATERALS="$(jq -cn --arg xlm "$XLM_SAC" '[$xlm]')"

REGISTRY="$(deploy_contract collateral_registry collateral_registry \
  --star-usd "$STAR_USD_SAC" \
  --lucent-admin "$ADMIN_ADDRESS" \
  --initial-collaterals "$INITIAL_COLLATERALS")"
CONTROLLER="$(deploy_contract star_usd_controller star_usd_controller \
  --admin "$ADMIN_ADDRESS" \
  --sac "$STAR_USD_SAC")"

if ! step_done star_usd_admin_transferred; then
  log "transferring starUSD SAC admin to controller"
  invoke_as "$ISSUER_SOURCE" "$STAR_USD_SAC" set_admin --new-admin "$CONTROLLER" >/dev/null
  mark_step star_usd_admin_transferred
fi

invoke_admin_step controller_registry_bound "$CONTROLLER" set_collateral_registry \
  --admin "$ADMIN_ADDRESS" --registry "$REGISTRY"

if [[ "${E2E_LOCK_ISSUER:-0}" == "1" ]] && ! step_done star_usd_issuer_locked; then
  log "locking starUSD issuer (E2E_LOCK_ISSUER=1)"
  stellar tx new set-options \
    --quiet --network "$NETWORK" --source-account "$ISSUER_SOURCE" \
    --master-weight 0 >/dev/null
  mark_step star_usd_issuer_locked
else
  log "skipping permanent issuer lock (local default)"
fi

PRICE_FEED="$(deploy_contract xlm_usd_test_oracle xlm_usd_test_oracle \
  --admin "$ADMIN_ADDRESS" \
  --xlm-sac "$XLM_SAC" \
  --initial-price "$INITIAL_XLM_PRICE" \
  --max-age "$PRICE_FEED_MAX_AGE")"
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
TROVE_NFT="$(deploy_contract trove_nft trove_nft \
  --admin-registry "$REGISTRY" \
  --base-uri "$TROVE_NFT_BASE_URI" \
  --name "$TROVE_NFT_NAME" \
  --symbol "$TROVE_NFT_SYMBOL")"
BRANCH_MANAGER="$(deploy_contract branch_manager branch_manager \
  --admin-registry "$REGISTRY" \
  --collateral-address "$XLM_SAC" \
  --parameters "$RISK_PARAMETERS_ARG" \
  --bootstrapping true)"
TROVE_NFT_RENDERER="$(deploy_contract trove_nft_renderer trove_nft_renderer \
  --branch-manager "$BRANCH_MANAGER")"
COORDINATOR="$(deploy_contract branch_registration_coordinator branch_registration_coordinator \
  --registry-address "$REGISTRY")"

# --- Bind roles --------------------------------------------------------------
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
  --arg bo "$BORROWER_OPERATIONS" --arg tm "$TROVE_MANAGER" --arg nft "$TROVE_NFT" \
  --arg ap "$ACTIVE_POOL" --arg dp "$DEFAULT_POOL" --arg price_feed "$PRICE_FEED" \
  --arg sp "$STABILITY_POOL" --arg csp "$COLL_SURPLUS_POOL" \
  --arg controller "$CONTROLLER" --arg registry "$REGISTRY" --arg sorted "$SORTED_TROVES" \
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

YIELD_SPLIT="$(manifest_get '.risk_parameters.stability_pool_yield_split')"

invoke_admin_step active_pool_bound "$ACTIVE_POOL" bind_roles \
  --admin "$ADMIN_ADDRESS" --roles "$ACTIVE_ROLES" \
  --stability-pool-yield-split "$YIELD_SPLIT"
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
invoke_admin_step borrower_operations_bound "$BORROWER_OPERATIONS" bind_components \
  --admin "$ADMIN_ADDRESS" --roles "$BORROWER_ROLES"

# --- Propose + activate ------------------------------------------------------
invoke_admin_step registration_authority_set "$REGISTRY" set_branch_factory \
  --admin "$ADMIN_ADDRESS" --branch-factory "$COORDINATOR"

BRANCH="$(jq -cn \
  --arg token "$XLM_SAC" --arg tm "$TROVE_MANAGER" --arg nft "$TROVE_NFT" \
  --arg sp "$STABILITY_POOL" --arg bo "$BORROWER_OPERATIONS" \
  --arg ap "$ACTIVE_POOL" --arg bm "$BRANCH_MANAGER" \
  '{token:$token,trove_manager:$tm,trove_nft:$nft,stability_pool:$sp,borrower_operations:$bo,active_pool:$ap,branch_manager:$bm}')"

if ! step_done branch_proposed; then
  log "proposing XLM branch"
  invoke_as "$ADMIN_SOURCE" "$COORDINATOR" propose_branch \
    --admin "$ADMIN_ADDRESS" --branch "$BRANCH" >/dev/null
  manifest_update --argjson branch "$BRANCH" '.branch = $branch | .steps.branch_proposed = true'
fi

if ! step_done branch_activated; then
  log "activating XLM branch"
  invoke_as "$ADMIN_SOURCE" "$COORDINATOR" execute_branch \
    --admin "$ADMIN_ADDRESS" --token "$XLM_SAC" >/dev/null
  mark_step branch_activated
fi

# --- Bootstrap trove + unpause -----------------------------------------------
COLLATERAL="${E2E_BOOTSTRAP_COLLATERAL:-50000000000}"
BORROWED="${E2E_BOOTSTRAP_BORROWED:-1000000000}"
ANNUAL_RATE="${E2E_BOOTSTRAP_ANNUAL_RATE:-5000000000000}"
MAXIMUM_UPFRONT_FEE="${E2E_BOOTSTRAP_MAXIMUM_UPFRONT_FEE:-50000000}"

if ! step_done bootstrap_trove_opened; then
  ACTIVE_COUNT="$(view_contract "$TROVE_MANAGER" active_count | jq -r '.')"
  if [[ "$ACTIVE_COUNT" == "0" ]]; then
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
    log "opening admin bootstrap trove"
    OPEN_RESULT="$(invoke_as "$ADMIN_SOURCE" "$BORROWER_OPERATIONS" open_trove \
      --request "$OPEN_REQUEST")"
    TROVE_ID="$(printf '%s' "$OPEN_RESULT" | jq -r '.id')"
    [[ "$TROVE_ID" == "1" ]] || die "expected bootstrap trove id 1, got $TROVE_ID"
  else
    TROVE_ID=1
  fi
  manifest_update \
    --argjson trove_id "$TROVE_ID" \
    --arg collateral "$COLLATERAL" \
    --arg borrowed "$BORROWED" \
    --arg rate "$ANNUAL_RATE" \
    '.bootstrap = {
      trove_id: $trove_id,
      collateral_base_units: $collateral,
      borrowed_base_units: $borrowed,
      annual_rate: $rate
    } | .steps.bootstrap_trove_opened = true'
fi

TROVE_ID="$(manifest_get '.bootstrap.trove_id')"

if ! step_done branch_bootstrapped; then
  if [[ "$(view_contract "$BRANCH_MANAGER" bootstrapping | jq -r '.')" == "true" ]]; then
    log "complete_bootstrap"
    invoke_as "$ADMIN_SOURCE" "$BRANCH_MANAGER" complete_bootstrap \
      --admin-address "$ADMIN_ADDRESS" >/dev/null
  fi
  if [[ "$(view_contract "$BRANCH_MANAGER" minting_debt_allowed | jq -r '.')" == "false" ]]; then
    log "unpause_minting_debt"
    invoke_as "$ADMIN_SOURCE" "$BRANCH_MANAGER" unpause_minting_debt \
      --authority "$ADMIN_ADDRESS" >/dev/null
  fi
  mark_step branch_bootstrapped
fi

# --- JS deployment.json ------------------------------------------------------
jq -n \
  --arg rpc "$RPC_URL" \
  --arg horizon "$HORIZON_URL" \
  --arg friendbot "$FRIENDBOT_URL" \
  --arg passphrase "$PASSPHRASE" \
  --arg admin "$ADMIN_ADDRESS" \
  --arg issuer "$ISSUER_ADDRESS" \
  --arg treasury "$TREASURY_ADDRESS" \
  --arg borrower_a "$BORROWER_A_ADDRESS" \
  --arg borrower_b "$BORROWER_B_ADDRESS" \
  --arg borrower_c "$BORROWER_C_ADDRESS" \
  --arg xlm "$XLM_SAC" \
  --arg star_sac "$STAR_USD_SAC" \
  --arg star_classic "$STAR_USD_ASSET" \
  --arg code "$ASSET_CODE" \
  --arg registry "$REGISTRY" \
  --arg controller "$CONTROLLER" \
  --arg price_feed "$PRICE_FEED" \
  --arg active_pool "$ACTIVE_POOL" \
  --arg default_pool "$DEFAULT_POOL" \
  --arg csp "$COLL_SURPLUS_POOL" \
  --arg sp "$STABILITY_POOL" \
  --arg tm "$TROVE_MANAGER" \
  --arg sorted "$SORTED_TROVES" \
  --arg bo "$BORROWER_OPERATIONS" \
  --arg nft "$TROVE_NFT" \
  --arg renderer "$TROVE_NFT_RENDERER" \
  --arg bm "$BRANCH_MANAGER" \
  --arg coordinator "$COORDINATOR" \
  --argjson trove_id "$(manifest_get '.bootstrap.trove_id')" \
  --arg coll "$(manifest_get '.bootstrap.collateral_base_units')" \
  --arg borrowed "$(manifest_get '.bootstrap.borrowed_base_units')" \
  --arg rate "$(manifest_get '.bootstrap.annual_rate')" \
  --argjson risk "$RISK_PARAMETERS" \
  '{
    schema_version: 1,
    network: {
      name: "local",
      passphrase: $passphrase,
      rpc_url: $rpc,
      horizon_url: $horizon,
      friendbot_url: $friendbot
    },
    accounts: {
      admin: $admin,
      issuer: $issuer,
      treasury: $treasury,
      borrower_a: $borrower_a,
      borrower_b: $borrower_b,
      borrower_c: $borrower_c
    },
    assets: {
      native_xlm_sac: $xlm,
      star_usd: {code: $code, classic_asset: $star_classic, sac: $star_sac}
    },
    contracts: {
      collateral_registry: $registry,
      star_usd_controller: $controller,
      xlm_usd_test_oracle: $price_feed,
      active_pool: $active_pool,
      default_pool: $default_pool,
      coll_surplus_pool: $csp,
      stability_pool: $sp,
      trove_manager: $tm,
      sorted_troves: $sorted,
      borrower_operations: $bo,
      trove_nft: $nft,
      trove_nft_renderer: $renderer,
      branch_manager: $bm,
      branch_registration_coordinator: $coordinator
    },
    bootstrap: {
      trove_id: $trove_id,
      collateral_base_units: $coll,
      borrowed_base_units: $borrowed,
      annual_rate: $rate
    },
    risk_parameters: $risk
  }' >"$DEPLOYMENT_OUT"

STACK_PIN="$E2E_DIR/stack.json"
LIMITS_PROFILE="${E2E_SOROBAN_LIMITS:-testnet}"
IMAGE_ID="$(docker inspect lucent-e2e-stellar --format '{{.Image}}' 2>/dev/null || true)"
REPO_DIGEST="$(docker inspect lucent-e2e-stellar --format '{{index .RepoDigests 0}}' 2>/dev/null || true)"
jq -n \
  --arg pin "$(cat "$STACK_PIN" 2>/dev/null || echo '{}')" \
  --arg cli "$(stellar version 2>/dev/null | head -n 1 || true)" \
  --arg rustc "$(rustc --version 2>/dev/null || true)" \
  --arg rust "$(rustc --version --verbose 2>/dev/null | awk -F': ' '/^release:/{print $2}')" \
  --arg node "$(node --version 2>/dev/null || true)" \
  --arg sdk "$(node -p "require('$E2E_DIR/package.json').dependencies['@stellar/stellar-sdk']" 2>/dev/null || true)" \
  --arg limits "$LIMITS_PROFILE" \
  --arg image "$IMAGE_ID" \
  --arg digest "$REPO_DIGEST" \
  --arg local_dir "$LOCAL_DIR" \
  '{
    recorded_at: (now | todateiso8601),
    local_dir: $local_dir,
    limits_profile: $limits,
    stellar_cli: $cli,
    rustc: $rustc,
    node: $node,
    stellar_sdk: $sdk,
    container_image: $image,
    container_digest: $digest,
    pin: (try ($pin | fromjson) catch {})
  }' >"$LOCAL_DIR/stack-run.json" || true

log "bootstrap complete"
log "deployment: $DEPLOYMENT_OUT"
log "stack-run: $LOCAL_DIR/stack-run.json"
log "active_count=$(view_contract "$TROVE_MANAGER" active_count | jq -r '.')"
log "minting_debt_allowed=$(view_contract "$BRANCH_MANAGER" minting_debt_allowed | jq -r '.')"
