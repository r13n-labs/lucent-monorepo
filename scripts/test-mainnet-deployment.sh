#!/usr/bin/env bash
# Disposable signed CLI rehearsal. --mainnet-oracles reads public oracle state
# and resource settings; every transaction is submitted only to loopback.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
mkdir -p .local
RUN="$(mktemp -d "$ROOT/.local/mainnet-deployment.XXXXXX")"
MAINNET_ORACLES=false
if [[ "${1:-}" == --mainnet-oracles ]]; then MAINNET_ORACLES=true; shift; fi
[[ $# == 0 ]] || { echo 'usage: test-mainnet-deployment.sh [--mainnet-oracles]' >&2; exit 2; }
PORT="${LUCENT_REHEARSAL_PORT:-18001}"
[[ "$PORT" =~ ^[0-9]+$ ]] || { echo 'invalid local port' >&2; exit 1; }
CONTAINER="lucent-deploy-rehearsal-$$"
# Protocol 28 is supported by this pinned image. This exercises real CLI,
# classic accounts, native XLM and testnet resource limits, not protocol-29
# mainnet oracle state (covered by test-mainnet-fork.sh).
IMAGE=stellar/quickstart@sha256:72bdd3ee7eb2e5be3cde78bdb7229194532f5c0b4bb05f0aa85ecda65f3fd113
PROTOCOL=28
LIMITS=testnet
DOCKER_ARGS=()
if [[ "$MAINNET_ORACLES" == true ]]; then
  IMAGE=stellar/quickstart@sha256:98aee740175ce318aa89ad0ac435f773c8473ed011591b15df261f5e82f4533e
  PROTOCOL=29
  LIMITS=mainnet-capture
  stellar contract build --optimize --locked >"$RUN/wasm-build.log" 2>&1
  cargo build --manifest-path tools/oracle-state-import/Cargo.toml --release --target wasm32v1-none --locked >"$RUN/import-build.log" 2>&1
  node scripts/mainnet/rehearsal/oracle-state.mjs settings "$RUN"
  DOCKER_ARGS=(-v "$RUN/mainnet-settings.json:/opt/stellar-default/local/core/etc/config-settings/p29/mainnet-capture.json:ro")
fi
cleanup() {
  local status=$?
  docker logs "$CONTAINER" >"$RUN/network.log" 2>&1 || true
  if [[ "$status" == 0 || "${LUCENT_KEEP_FAILED_REHEARSAL:-0}" != 1 ]]; then
    docker rm -f "$CONTAINER" >/dev/null
  else
    echo "Failed rehearsal container retained for diagnosis: $CONTAINER"
  fi
  echo "Rehearsal evidence: $RUN"
}
trap cleanup EXIT
docker run -d --name "$CONTAINER" -p "127.0.0.1:$PORT:8000" "${DOCKER_ARGS[@]}" "$IMAGE" \
  --local --limits "$LIMITS" --protocol-version "$PROTOCOL" >/dev/null
for _ in {1..60}; do
  if curl --fail --silent "http://127.0.0.1:$PORT/" | jq -e --argjson version "$PROTOCOL" '.current_protocol_version == $version' >/dev/null; then break; fi
  sleep 1
done
curl --fail --silent "http://127.0.0.1:$PORT/" | jq -e --argjson version "$PROTOCOL" '.current_protocol_version == $version' >/dev/null

export XDG_CONFIG_HOME="$RUN/config"
LUCENT_REAL_STELLAR="$(command -v stellar)"
export LUCENT_REAL_STELLAR
export LUCENT_REHEARSAL_MARKER="$RUN/interrupted"
mkdir -p "$RUN/bin"
# Fail only AFTER the real transaction succeeds. This models a process dying
# between confirmation and its manifest write; it does not mock authorization.
cat >"$RUN/bin/stellar" <<'PY'
#!/usr/bin/env python3
import os, subprocess, sys
from pathlib import Path
args = sys.argv[1:]
result = subprocess.run([os.environ['LUCENT_REAL_STELLAR']] + args, stdout=subprocess.PIPE)
target = os.environ.get('LUCENT_REHEARSAL_STOP_AFTER')
direct = target and target in args and ('--send=yes' in args or args[:2] == ['contract', 'extend'])
multisig = target and target == os.environ.get('LUCENT_MULTISIG_STEP') and args[:2] == ['tx', 'send']
deployer_launch = target == 'public_launch' and os.environ.get('LUCENT_RELEASE_PHASE') == 'launch' and args[:2] == ['tx', 'send']
if result.returncode == 0 and (direct or multisig or deployer_launch):
    Path(os.environ['LUCENT_REHEARSAL_MARKER']).write_text(target)
    sys.exit(97)
sys.stdout.buffer.write(result.stdout)
sys.exit(result.returncode)
PY
chmod +x "$RUN/bin/stellar"
export PATH="$RUN/bin:$PATH"
for role in admin issuer treasury borrower guardian; do
  stellar keys generate "rehearsal-$role" >/dev/null 2>&1
  address="$(stellar keys public-key "rehearsal-$role")"
  curl --noproxy 127.0.0.1 --retry 10 --retry-delay 1 --retry-connrefused --fail --silent --show-error --max-time 30 "http://127.0.0.1:$PORT/friendbot?addr=$address" >/dev/null
done
# Friendbot confirms on Core before Horizon has necessarily ingested accounts.
# Wait for the newest funded account before running the release preflight.
for _ in {1..150}; do
  if curl --fail --silent --max-time 5 "http://127.0.0.1:$PORT/accounts/$address" >/dev/null; then break; fi
  sleep 2
done
curl --fail --silent --show-error --max-time 5 "http://127.0.0.1:$PORT/accounts/$address" >/dev/null
jq '.network="local" | .name="mainnet-deployment-rehearsal" |
  .price_feed={kind:"test_oracle",initial_price:"20000000000000",max_age:"2592000"}' \
  config/branches/mainnet-xlm-reflector-redstone.json >"$RUN/profile.json"
export LUCENT_NETWORK=local LUCENT_RPC_URL="http://127.0.0.1:$PORT/soroban/rpc"
export LUCENT_HORIZON_URL="http://127.0.0.1:$PORT" LUCENT_MANIFEST="$RUN/deployment.json"
export LUCENT_DEPLOYMENT_PROFILE="$RUN/profile.json" LUCENT_ENV_FILE=
LUCENT_ADMIN_ADDRESS="$(stellar keys public-key rehearsal-admin)"
export LUCENT_ADMIN_SOURCE=rehearsal-admin LUCENT_ADMIN_ADDRESS
LUCENT_STAR_USD_ISSUER_ADDRESS="$(stellar keys public-key rehearsal-issuer)"
export LUCENT_STAR_USD_ISSUER_SOURCE=rehearsal-issuer LUCENT_STAR_USD_ISSUER_ADDRESS
LUCENT_TREASURY_ADDRESS="$(stellar keys public-key rehearsal-treasury)"
export LUCENT_TREASURY_SOURCE=rehearsal-treasury LUCENT_TREASURY_ADDRESS
LUCENT_REGISTRY_PAUSE_GUARDIAN_ADDRESS="$(stellar keys public-key rehearsal-guardian)"
export LUCENT_REGISTRY_PAUSE_GUARDIAN_ADDRESS
export LUCENT_BRANCH_PAUSE_GUARDIAN_ADDRESS="$LUCENT_ADMIN_ADDRESS"
# A real 2-of-3 account; the master alone cannot accept admin or launch.
for role in signer-a signer-b; do
  stellar keys generate "rehearsal-$role" >/dev/null 2>&1
  stellar tx new set-options --quiet --rpc-url "$LUCENT_RPC_URL" \
    --network-passphrase 'Standalone Network ; February 2017' --source-account rehearsal-treasury \
    --signer "$(stellar keys public-key "rehearsal-$role")" --signer-weight 1 >/dev/null
done
stellar tx new set-options --quiet --rpc-url "$LUCENT_RPC_URL" \
  --network-passphrase 'Standalone Network ; February 2017' --source-account rehearsal-treasury \
  --master-weight 1 --low-threshold 2 --med-threshold 2 --high-threshold 2 >/dev/null
for _ in {1..30}; do
  if curl --fail --silent "$LUCENT_HORIZON_URL/accounts/$LUCENT_TREASURY_ADDRESS" | \
    jq -e '.thresholds.med_threshold == 2 and .thresholds.high_threshold == 2' >/dev/null; then break; fi
  sleep 1
done
if [[ "$MAINNET_ORACLES" == true ]]; then
  node scripts/mainnet/rehearsal/oracle-state.mjs verify-settings "$RUN"
  node scripts/mainnet/rehearsal/oracle-state.mjs import "$RUN"
  LUCENT_PROVIDER_SNAPSHOT="$RUN/provider-snapshot.json" \
    LUCENT_WASM_DIR="$ROOT/target/wasm32v1-none/release" \
    CARGO_TARGET_DIR="$ROOT/target/mainnet-fork-tests" \
    cargo test --manifest-path tools/mainnet-fork-tests/Cargo.toml --locked --test reflector_xlm \
      refreshed_unmodified_mainnet_providers_match_production_feed -- --ignored >"$RUN/original-provider-test.log" 2>&1
fi
export LUCENT_TROVE_NFT_BASE_URI=
export LUCENT_TROVE_NFT_NAME='Lucent XLM Trove' LUCENT_TROVE_NFT_SYMBOL=LUCENTXLM
export LUCENT_BOOTSTRAP_COLLATERAL=68280000000 LUCENT_BOOTSTRAP_BORROWED=5000000000
export LUCENT_BOOTSTRAP_ANNUAL_RATE=5000000000000 LUCENT_BOOTSTRAP_MAXIMUM_UPFRONT_FEE=50000000
export LUCENT_BOOTSTRAP_MINIMUM_COLLATERAL_RATIO=150000000000000
export LUCENT_CONFIRM_STAR_USD_ISSUER_LOCK=yes LUCENT_CONFIRM_BRANCH_ACTIVATION=yes
export LUCENT_CONFIRM_BRANCH_BOOTSTRAP=yes LUCENT_CONFIRM_PUBLIC_LAUNCH=yes
export LUCENT_CONFIRM_ADMIN_HANDOVER=yes

sign_request() {
  local unsigned="$1" signed="$2"
  stellar tx sign --quiet --rpc-url "$LUCENT_RPC_URL" \
    --network-passphrase 'Standalone Network ; February 2017' --sign-with-key rehearsal-treasury \
    "$unsigned" >"$signed.one"
  stellar tx sign --quiet --rpc-url "$LUCENT_RPC_URL" \
    --network-passphrase 'Standalone Network ; February 2017' --sign-with-key rehearsal-signer-a \
    "$signed.one" >"$signed"
}
phase() {
  local status=0 step phase_name="$1" suffix="${2:-normal}"
  bash "scripts/mainnet/$phase_name.sh" --rehearsal >"$RUN/$phase_name-$suffix.log" 2>&1 || status=$?
  while [[ "$status" == 75 ]]; do
    case "$phase_name" in
      deploy) step=treasury_trustline ;;
      handover-admin)
        if jq -e '.governance.current_admin == .accounts.treasury' "$LUCENT_MANIFEST" >/dev/null; then
          step=branch_guardian
        else step=admin_accept; fi ;;
      *) echo "unexpected signature request from $phase_name" >&2; return 1 ;;
    esac
    sign_request "$LUCENT_MANIFEST.signing/$step.unsigned.xdr" "$RUN/$step.signed.xdr" || return
    # Core must reject a single signature for each multisig step, including the
    # branch guardian assignment after admin acceptance.
    if stellar tx send --rpc-url "$LUCENT_RPC_URL" \
      --network-passphrase 'Standalone Network ; February 2017' "$RUN/$step.signed.xdr.one" \
      >"$RUN/$step-single-signer.log" 2>&1; then
      echo "single signer unexpectedly authorized $step" >&2; return 1
    fi
    rg -i 'bad.?auth' "$RUN/$step-single-signer.log" >/dev/null || { cat "$RUN/$step-single-signer.log" >&2; return 1; }
    status=0
    LUCENT_SIGNED_TRANSACTION_FILE="$RUN/$step.signed.xdr" \
      bash "scripts/mainnet/$phase_name.sh" --rehearsal >>"$RUN/$phase_name-$suffix.log" 2>&1 || status=$?
  done
  return "$status"
}
interrupt_phase() {
  local phase_name="$1" method="$2"
  rm -f "$LUCENT_REHEARSAL_MARKER"
  export LUCENT_REHEARSAL_STOP_AFTER="$method"
  if phase "$phase_name" "$method-interrupted"; then echo "expected interruption after $method" >&2; exit 1; fi
  [[ "$(cat "$LUCENT_REHEARSAL_MARKER")" == "$method" ]] || { echo "failed before $method; inspect $RUN" >&2; exit 1; }
  unset LUCENT_REHEARSAL_STOP_AFTER
}
interrupt_phase deploy set_admin
interrupt_phase deploy set_collateral_registry
interrupt_phase deploy set_pause_guardian
interrupt_phase deploy extend
phase deploy
phase verify
interrupt_phase activate-branch set_branch_factory
interrupt_phase activate-branch propose_branch
interrupt_phase activate-branch execute_branch
phase activate-branch
interrupt_phase bootstrap-branch open_trove
interrupt_phase bootstrap-branch complete_bootstrap
interrupt_phase bootstrap-branch extend
phase bootstrap-branch
phase bootstrap-branch repeated
phase verify after-bootstrap
[[ "$(jq -r '.ttl.deploy.verified and .ttl.bootstrap.verified' "$LUCENT_MANIFEST")" == true ]]
rg '0 extensions submitted' "$RUN/bootstrap-branch-repeated.log" >/dev/null

# Read and write only this disposable deployment, using real CLI authorization.
export LUCENT_DEPLOYMENT_MODE=rehearsal
source scripts/testnet/common.sh
require_release_inputs
BRANCH_MANAGER="$(contract_address branch_manager)"
TROVE_MANAGER="$(contract_address trove_manager)"
[[ "$(view_contract "$BRANCH_MANAGER" minting_debt_allowed | jq -r .)" == false ]]
[[ "$(view_contract "$TROVE_MANAGER" active_count | jq -r .)" == 1 ]]
if LUCENT_CONFIRM_PUBLIC_LAUNCH='' bash scripts/mainnet/launch.sh --rehearsal >"$RUN/launch-unconfirmed.log" 2>&1; then exit 1; fi
if phase handover-admin before-launch; then echo 'handover accepted before deployer launch' >&2; exit 1; fi
interrupt_phase launch public_launch
[[ "$(view_contract "$BRANCH_MANAGER" minting_debt_allowed | jq -r .)" == true ]]
[[ "$(view_contract "$(contract_address collateral_registry)" lucent_admin | jq -r .)" == "$LUCENT_ADMIN_ADDRESS" ]]
[[ "$(jq -r '.launch.source == .accounts.admin and (.signing.public_launch == null)' "$LUCENT_MANIFEST")" == true ]]
if phase handover-admin unresolved-launch; then echo 'handover accepted an unrecorded launch' >&2; exit 1; fi
# An emergency pause after a successful but unrecorded deployer launch is
# ambiguous. Recovery must stop; only the test operator explicitly unpauses.
invoke_as rehearsal-admin "$BRANCH_MANAGER" pause_minting_debt --authority "$LUCENT_ADMIN_ADDRESS" >/dev/null
if phase launch paused-before-recovery; then echo 'unresolved paused launch was accepted' >&2; exit 1; fi
[[ "$(view_contract "$BRANCH_MANAGER" minting_debt_allowed | jq -r .)" == false ]]
invoke_as rehearsal-admin "$BRANCH_MANAGER" unpause_minting_debt --authority "$LUCENT_ADMIN_ADDRESS" >/dev/null
# Public activity can occur before launch recovery and before admin handover.
BORROWER_ADDRESS="$(stellar keys public-key rehearsal-borrower)"
stellar tx new change-trust --quiet "${NETWORK_ARGS[@]}" --source-account rehearsal-borrower \
  --line "$(manifest_get '.assets.star_usd.classic_asset')" >/dev/null
PUBLIC_OPEN="$(jq -cn --arg owner "$BORROWER_ADDRESS" --arg collateral "$((LUCENT_BOOTSTRAP_COLLATERAL * 4 / 5))" \
  '{owner:$owner,collateral_amount:$collateral,borrowed_amount:"5000000000",
    annual_interest_rate:"6000000000000",maximum_upfront_fee:"10000000",
    batch_manager:null,ordering_hint:{previous_id:1,next_id:null}}')"
[[ "$(invoke_as rehearsal-borrower "$(contract_address borrower_operations)" \
  open_trove --request "$PUBLIC_OPEN" | jq -r .id)" == 2 ]]
[[ "$(view_contract "$TROVE_MANAGER" active_count | jq -r .)" == 2 ]]
phase launch recovered
phase verify launched-before-handover
interrupt_phase handover-admin propose_lucent_admin
[[ "$(view_contract "$BRANCH_MANAGER" minting_debt_allowed | jq -r .)" == true ]]
# A guardian can pause while multisig signatures are collected. Complete the
# remaining handover while paused, without changing the pause state.
invoke_as rehearsal-guardian "$(contract_address collateral_registry)" pause_branch_minting \
  --authority "$LUCENT_REGISTRY_PAUSE_GUARDIAN_ADDRESS" --token "$(manifest_get '.assets.native_xlm_sac')" >/dev/null
interrupt_phase handover-admin admin_accept
interrupt_phase handover-admin branch_guardian
phase handover-admin recovered
phase handover-admin repeated
phase verify after-handover
[[ "$(view_contract "$BRANCH_MANAGER" minting_debt_allowed | jq -r .)" == false ]]
phase launch repeated-after-handover-pause
[[ "$(view_contract "$BRANCH_MANAGER" minting_debt_allowed | jq -r .)" == false ]]
[[ "$(view_contract "$(contract_address trove_nft)" owner_of --token-id 1 | jq -r .)" == "$LUCENT_ADMIN_ADDRESS" ]]
if stellar contract invoke --no-cache "${NETWORK_ARGS[@]}" --source-account "$ADMIN_SOURCE" \
  --id "$BRANCH_MANAGER" --send=yes -- unpause_minting_debt --authority "$LUCENT_ADMIN_ADDRESS" \
  >"$RUN/old-admin-rejected.log" 2>&1; then
  echo 'former admin retained authority' >&2; exit 1
fi
rg 'HostError' "$RUN/old-admin-rejected.log" >/dev/null

multisig_invoke() {
  stellar contract invoke --quiet --no-cache "${NETWORK_ARGS[@]}" \
    --source-account "$LUCENT_TREASURY_ADDRESS" --id "$BRANCH_MANAGER" --build-only \
    -- "$1" --authority "$LUCENT_TREASURY_ADDRESS" >"$RUN/control.raw.xdr"
  stellar tx simulate --quiet --no-cache "${NETWORK_ARGS[@]}" \
    --source-account "$LUCENT_TREASURY_ADDRESS" "$RUN/control.raw.xdr" >"$RUN/control.unsigned.xdr"
  sign_request "$RUN/control.unsigned.xdr" "$RUN/control.signed.xdr"
  stellar tx send --quiet --no-cache "${NETWORK_ARGS[@]}" "$RUN/control.signed.xdr" >/dev/null
}
multisig_invoke unpause_minting_debt
# Exercise the existing two guardian roles after handover with signed G-account
# transactions. Each pauses the XLM branch, but neither can unpause or reassign.
for source in rehearsal-guardian rehearsal-admin; do
  guardian="$(stellar keys public-key "$source")"
  if [[ "$source" == rehearsal-guardian ]]; then
    target="$(contract_address collateral_registry)"
    pause_method=pause_branch_minting
    unpause_method=unpause_branch_minting
    pause_args=(--authority "$guardian" --token "$(manifest_get '.assets.native_xlm_sac')")
    admin_flag=--admin
    denied=3
  else
    target="$BRANCH_MANAGER"
    pause_method=pause_minting_debt
    unpause_method=unpause_minting_debt
    pause_args=(--authority "$guardian")
    admin_flag=--admin-address
    denied=4
  fi
  invoke_as "$source" "$target" "$pause_method" "${pause_args[@]}" >/dev/null
  [[ "$(view_contract "$BRANCH_MANAGER" minting_debt_allowed | jq -r .)" == false ]]
  for method in "$unpause_method" set_pause_guardian; do
    args=("${pause_args[@]}")
    if [[ "$method" == set_pause_guardian ]]; then args=("$admin_flag" "$guardian" --new-guardian "$guardian"); fi
    if stellar contract invoke --no-cache "${NETWORK_ARGS[@]}" --source-account "$source" \
      --id "$target" --send=yes -- "$method" "${args[@]}" \
      >"$RUN/$source-$method-rejected.log" 2>&1; then
      echo 'guardian gained administrative authority' >&2; exit 1
    fi
    rg "HostError.*Error\\(Contract, #$denied\\)" "$RUN/$source-$method-rejected.log" >/dev/null
  done
  multisig_invoke unpause_minting_debt
done
multisig_invoke pause_minting_debt
phase launch repeated-after-pause
phase handover-admin repeated-after-pause
phase verify paused-final
[[ "$(view_contract "$BRANCH_MANAGER" minting_debt_allowed | jq -r .)" == false ]]
echo 'PASS: maximum TTL, deployer launch before handover, public borrowing and interrupted launch recovery before handover, real multisig authorization with single-signer/old-admin rejection, handover preserving a guardian pause, both existing pause-only guardians, and preserved bootstrap ownership'
