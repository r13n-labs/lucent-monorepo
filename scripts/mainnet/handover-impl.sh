#!/usr/bin/env bash
set -euo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")/../testnet" && pwd)/common.sh"
require_deployment_network
[[ "${LUCENT_CONFIRM_ADMIN_HANDOVER:-}" == yes ]] || die "set LUCENT_CONFIRM_ADMIN_HANDOVER=yes after reviewing the multisig"
step_done branch_activated && step_done branch_bootstrapped || die "complete bootstrap before handover"
step_done public_launch || die "complete and record deployer launch before admin handover"
require_deployer_launch_record
if step_done admin_handover_accepted; then
  require_handover_complete
  log "admin handover already complete; no transaction sent"
  exit 0
fi
REGISTRY="$(contract_address collateral_registry)"
BRANCH_MANAGER="$(contract_address branch_manager)"
ORIGINAL_ADMIN="$(manifest_get '.accounts.admin')"
TARGET_ADMIN="$(manifest_get '.accounts.treasury')"
release_multisig policy
release_ttl verify --require-bootstrap
# Public borrowing/redemptions may already have changed the bootstrap trove.
# Verify release configuration, not the pre-launch one-trove snapshot. Never
# change the current pause state, including a pause while signatures circulate.
CURRENT_ADMIN="$(view_contract "$REGISTRY" lucent_admin | jq -r .)"
if [[ "$CURRENT_ADMIN" == "$ORIGINAL_ADMIN" ]]; then
  bash "$SCRIPT_DIR/verify.sh"
  verify_governance_authority "$ORIGINAL_ADMIN"
  PENDING_ADMIN="$(view_contract "$REGISTRY" pending_lucent_admin | jq -r .)"
  [[ "$PENDING_ADMIN" == null || "$PENDING_ADMIN" == "$TARGET_ADMIN" ]] || die "a different administrator is pending"
  if [[ "$PENDING_ADMIN" == null ]]; then
    step_done admin_handover_proposed && die "recorded admin proposal is missing"
    mark_step admin_handover_requested
    invoke_as "$ADMIN_SOURCE" "$REGISTRY" propose_lucent_admin \
      --admin "$ORIGINAL_ADMIN" --new-admin "$TARGET_ADMIN" >/dev/null
  else
    step_done admin_handover_requested || die "admin proposal was made outside this release flow"
  fi
  [[ "$(view_contract "$REGISTRY" pending_lucent_admin | jq -r .)" == "$TARGET_ADMIN" ]] || die "cannot verify admin proposal"
  mark_step admin_handover_proposed
  release_multisig transact --step admin_accept
  unset LUCENT_SIGNED_TRANSACTION_FILE LUCENT_REFRESH_SIGNING_REQUEST
elif [[ "$CURRENT_ADMIN" == "$TARGET_ADMIN" ]]; then
  step_done admin_handover_proposed || die "admin changed outside the recorded handover"
else
  die "unexpected registry administrator"
fi
[[ "$(view_contract "$REGISTRY" pending_lucent_admin | jq -r .)" == null ]] || die "admin acceptance did not clear the proposal"
manifest_update --arg admin "$TARGET_ADMIN" '.governance.current_admin = $admin'
record_multisig_completion admin_accept
discard_completed_acceptance_input
complete_branch_pause_guardian
verify_governance_authority "$TARGET_ADMIN"
bash "$SCRIPT_DIR/verify.sh"
manifest_update --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  '.governance.accepted_at = $at | .steps.admin_handover_accepted = true'
log "treasury multisig now holds protocol administration; handover did not change the borrowing pause state"
