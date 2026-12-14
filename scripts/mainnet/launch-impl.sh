#!/usr/bin/env bash
set -euo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")/../testnet" && pwd)/common.sh"
require_deployment_network
[[ -f "$MANIFEST" ]] || die "manifest not found"
[[ "${LUCENT_CONFIRM_PUBLIC_LAUNCH:-}" == yes ]] || die "review the verified deployment, then set LUCENT_CONFIRM_PUBLIC_LAUNCH=yes"
step_done branch_activated && step_done bootstrap_trove_opened && step_done branch_bootstrapped || die "branch activation and bootstrap must finish before launch"

# A launch command is never an incident-management unpause command.
if step_done public_launch; then
  log "launch already recorded; no transaction sent (later emergency pauses are preserved)"
  exit 0
fi
BRANCH_MANAGER="$(contract_address branch_manager)"
ORIGINAL_ADMIN="$(manifest_get '.accounts.admin')"
[[ "$(resolve_address "$ADMIN_SOURCE" "${LUCENT_ADMIN_ADDRESS:-}")" == "$ORIGINAL_ADMIN" ]] || die "launch signer must be the original deployer"
[[ "$(release_admin)" == "$ORIGINAL_ADMIN" ]] || die "deployer launch must precede admin handover"
! step_done admin_handover_requested || die "admin handover has already started"
[[ "$(view_contract "$(contract_address collateral_registry)" pending_lucent_admin | jq -r .)" == null ]] || die "resolve the pending admin proposal before launch"
verify_governance_authority "$ORIGINAL_ADMIN"
release_multisig policy
if step_done public_launch_requested; then require_deployer_launch_record; fi
MINTING_ALLOWED="$(view_contract "$BRANCH_MANAGER" minting_debt_allowed | jq -r .)"
if [[ "$MINTING_ALLOWED" == false ]]; then
  step_done public_launch_requested && die "a prior launch attempt is unresolved and borrowing is paused; inspect it before clearing the launch intent (never automatically reopen a possible emergency pause)"
  release_ttl verify --require-bootstrap
  bash "$SCRIPT_DIR/verify.sh"
  verify_release_bootstrap
  [[ "$(view_contract "$BRANCH_MANAGER" bootstrapping | jq -r .)" == false ]] || die "bootstrap is incomplete"
  [[ -z "${LUCENT_SIGNED_TRANSACTION_FILE:-}" ]] || die "deployer launch does not use a multisig signature file"
  # Prepare the exact transaction and persist its hash before sending. This
  # permits inspection after a lost response without blindly unpausing again.
  LAUNCH_TRANSACTION="$(stellar contract invoke --quiet --no-cache "${NETWORK_ARGS[@]}" \
    --source-account "$ADMIN_SOURCE" --id "$BRANCH_MANAGER" --build-only --inclusion-fee 10000 \
    -- unpause_minting_debt --authority "$ORIGINAL_ADMIN")"
  LAUNCH_TRANSACTION="$(printf '%s\n' "$LAUNCH_TRANSACTION" | stellar tx simulate --quiet --no-cache \
    "${NETWORK_ARGS[@]}" --source-account "$ORIGINAL_ADMIN")"
  LAUNCH_HASH="$(printf '%s\n' "$LAUNCH_TRANSACTION" | stellar tx hash "${NETWORK_ARGS[@]}")"
  [[ "$LAUNCH_HASH" =~ ^[0-9a-f]{64}$ ]] || die "invalid deployer launch transaction hash"
  manifest_update --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    --arg source "$ORIGINAL_ADMIN" --arg hash "$LAUNCH_HASH" --arg xdr "$LAUNCH_TRANSACTION" \
    '.launch = {requested_at:$at,source:$source,hash:$hash,unsigned_xdr:$xdr} | .steps.public_launch_requested = true'
  log "submitting deployer launch transaction: $LAUNCH_HASH"
  printf '%s\n' "$LAUNCH_TRANSACTION" | stellar tx sign --quiet "${NETWORK_ARGS[@]}" \
    --sign-with-key "$ADMIN_SOURCE" | stellar tx send --quiet --no-cache "${NETWORK_ARGS[@]}" >/dev/null
elif [[ "$MINTING_ALLOWED" == true ]]; then
  step_done public_launch_requested || die "borrowing was enabled outside the recorded launch flow"
  # Public operations may already have changed trove counts or redeemed the
  # anchor. Verify the launched configuration, without replaying bootstrap or
  # sending another unpause transaction.
  bash "$SCRIPT_DIR/verify.sh"
  log "recovering the completed launch transaction"
else
  die "invalid public borrowing state"
fi
[[ "$(view_contract "$BRANCH_MANAGER" minting_debt_allowed | jq -r .)" == true ]] || die "public borrowing is still paused"
manifest_update --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  '.launch.verified_at = $at | .steps.public_launch = true'
log "public borrowing enabled by deployer; complete the multisig admin handover next"
