#!/usr/bin/env bash
# Release governance is separate from the immutable deployer / first-trove owner.

# Two existing singular guardian roles, not an additional contract permission list.
# Blank means the role continues to follow the current protocol admin.
release_pause_guardians() {
  [[ -z "${LUCENT_PAUSE_GUARDIANS:-}" ]] || die "guardian lists are unsupported; configure the registry and branch guardian roles"
  PYTHONDONTWRITEBYTECODE=1 python3 - "$ROOT_DIR/scripts/mainnet" \
    "${LUCENT_REGISTRY_PAUSE_GUARDIAN_ADDRESS:-}" "${LUCENT_BRANCH_PAUSE_GUARDIAN_ADDRESS:-}" \
    "$LUCENT_ADMIN_ADDRESS" "$LUCENT_STAR_USD_ISSUER_ADDRESS" <<'PY'
import json, sys
sys.path.insert(0, sys.argv[1])
from ttl import address
registry, branch, deployer, issuer = sys.argv[2:]
try:
    for guardian in (registry, branch):
        if guardian:
            if not guardian.startswith("G") or guardian == issuer:
                raise ValueError("use a public G-account other than the locked issuer")
            address(guardian)
    if registry == deployer:
        raise ValueError("use the branch guardian role to retain the deployer after handover; leave registry guardian blank to follow admin")
except Exception as error:
    sys.exit(f"invalid pause guardian: {error}")
print(json.dumps({"registry": registry or None, "branch": branch or None}, separators=(",", ":")))
PY
}

verify_release_pause_guardians() {
  local admin="$1" registry branch plan
  plan="$(release_pause_guardians)"
  [[ "$(jq -cS .release.pause_guardians "$MANIFEST")" == "$(printf '%s' "$plan" | jq -cS .)" ]] || die "pause guardians differ from the recorded deployment plan"
  registry="$(printf '%s' "$plan" | jq -r --arg admin "$admin" '.registry // $admin')"
  # The branch override is installed by the multisig after acceptance. Until
  # then its existing default follows the current admin, including on recovery.
  branch="$admin"
  if step_done branch_pause_guardian_configured; then
    branch="$(printf '%s' "$plan" | jq -r --arg admin "$admin" '.branch // $admin')"
  fi
  [[ "$(view_contract "$(contract_address collateral_registry)" pause_guardian | jq -r .)" == "$registry" ]] || die "registry pause guardian mismatch"
  [[ "$(view_contract "$(contract_address branch_manager)" pause_guardian | jq -r .)" == "$branch" ]] || die "branch pause guardian mismatch"
}

configure_registry_pause_guardian() {
  local registry desired actual
  registry="$(contract_address collateral_registry)"
  desired="$(release_pause_guardians | jq -r --arg admin "$ADMIN_ADDRESS" '.registry // $admin')"
  actual="$(view_contract "$registry" pause_guardian | jq -r .)"
  if [[ "$actual" != "$desired" ]]; then
    ! step_done registry_pause_guardian_configured && [[ "$actual" == "$ADMIN_ADDRESS" ]] || die "registry guardian changed after configuration"
    [[ "$(view_contract "$registry" lucent_admin | jq -r .)" == "$ADMIN_ADDRESS" ]] || die "initial deployer no longer holds administration"
    invoke_as "$ADMIN_SOURCE" "$registry" set_pause_guardian \
      --admin "$ADMIN_ADDRESS" --new-guardian "$desired" >/dev/null
  fi
  [[ "$(view_contract "$registry" pause_guardian | jq -r .)" == "$desired" ]] || die "cannot verify registry guardian"
  if ! step_done registry_pause_guardian_configured; then mark_step registry_pause_guardian_configured; fi
}

complete_branch_pause_guardian() {
  local branch admin desired actual
  branch="$(contract_address branch_manager)"
  admin="$(manifest_get '.accounts.treasury')"
  [[ "$(view_contract "$branch" admin | jq -r .)" == "$admin" ]] || die "branch guardian assignment requires completed admin acceptance"
  desired="$(release_pause_guardians | jq -r --arg admin "$admin" '.branch // $admin')"
  actual="$(view_contract "$branch" pause_guardian | jq -r .)"
  if [[ "$actual" != "$desired" ]]; then
    ! step_done branch_pause_guardian_configured && [[ "$actual" == "$admin" ]] || die "branch guardian changed after configuration"
    release_multisig transact --step branch_guardian
  fi
  [[ "$(view_contract "$branch" pause_guardian | jq -r .)" == "$desired" ]] || die "cannot verify branch guardian"
  record_multisig_completion branch_guardian
  if ! step_done branch_pause_guardian_configured; then mark_step branch_pause_guardian_configured; fi
}

# An interrupted acceptance can leave the operator rerunning with its signed
# envelope. Ignore only that exact completed transaction before requesting the
# next signature; a different file must still pass the ordinary body checks.
discard_completed_acceptance_input() {
  local expected actual
  [[ -n "${LUCENT_SIGNED_TRANSACTION_FILE:-}" ]] || return 0
  expected="$(manifest_get '.signing.admin_accept.hash')"
  [[ -n "$expected" ]] || return 0
  actual="$(stellar tx hash "${NETWORK_ARGS[@]}" < "$LUCENT_SIGNED_TRANSACTION_FILE")"
  if [[ "$actual" == "$expected" ]]; then
    unset LUCENT_SIGNED_TRANSACTION_FILE LUCENT_REFRESH_SIGNING_REQUEST
  fi
}

release_multisig() {
  PYTHONDONTWRITEBYTECODE=1 python3 "$ROOT_DIR/scripts/mainnet/multisig.py" \
    "$@" --manifest "$MANIFEST"
}

record_multisig_completion() {
  local step="$1"
  if [[ "$(manifest_get ".signing.$step.hash")" != "" ]]; then
    manifest_update --arg step "$step" --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
      '.signing[$step].status = "verified" | .signing[$step].verified_at = $at'
  fi
}

release_admin() {
  local current target original
  current="$(manifest_get '.governance.current_admin')"
  target="$(manifest_get '.accounts.treasury')"
  original="$(manifest_get '.accounts.admin')"
  [[ "$(manifest_get '.governance.target')" == "$target" ]] || die "missing or changed governance target"
  [[ "$current" == "$original" || "$current" == "$target" ]] || die "unexpected governance admin"
  printf '%s\n' "$current"
}

verify_governance_authority() {
  local expected="$1" role contract getter actual
  for role in collateral_registry star_usd_controller branch_registration_coordinator \
    active_pool default_pool coll_surplus_pool stability_pool sorted_troves \
    trove_manager trove_nft borrower_operations branch_manager xlm_usd_price_feed; do
    contract="$(contract_address "$role")"
    # Only the disposable test-oracle rehearsal lacks the production adapter.
    if [[ "$role" == xlm_usd_price_feed && -z "$contract" && "$LUCENT_DEPLOYMENT_MODE" == rehearsal ]]; then continue; fi
    require_contract_address "$role" "$contract"
    case "$role" in
      collateral_registry) getter=lucent_admin ;;
      branch_registration_coordinator) getter=registry_admin ;;
      *) getter='admin' ;;
    esac
    actual="$(view_contract "$contract" "$getter" | jq -r .)"
    [[ "$actual" == "$expected" ]] || die "$role still has a different admin"
    # StabilityPool uses the same shared upgrade implementation but exposes no
    # delay getter. Its exact Wasm is checked by verify.sh; the all-contract
    # governance integration test proves its seven-day delay with real auth.
    if [[ "$role" != stability_pool ]]; then
      [[ "$(view_contract "$contract" upgrade_timelock | jq -r .)" == 604800 ]] || die "$role upgrade delay mismatch"
    fi
    [[ "$(view_contract "$contract" pending_upgrade | jq -r .)" == null ]] || die "$role has a pending upgrade"
  done
  verify_release_pause_guardians "$expected"
  log "verified shared governance, planned guardians, upgrade delays and empty upgrade queues"
}

require_deployer_launch_record() {
  step_done public_launch_requested || die "missing deployer launch intent"
  [[ "$(manifest_get '.launch.source')" == "$(manifest_get '.accounts.admin')" && \
     "$(manifest_get '.launch.hash')" =~ ^[0-9a-f]{64}$ && \
     -n "$(manifest_get '.launch.unsigned_xdr')" ]] || die "missing or invalid deployer launch transaction record"
  [[ "$(manifest_get '.launch.unsigned_xdr' | stellar tx hash "${NETWORK_ARGS[@]}")" == \
     "$(manifest_get '.launch.hash')" ]] || die "deployer launch transaction hash mismatch"
}

require_handover_complete() {
  step_done admin_handover_accepted || die "complete the multisig admin handover"
  step_done branch_pause_guardian_configured || die "complete the branch guardian assignment"
  [[ "$(release_admin)" == "$(manifest_get '.accounts.treasury')" ]] || die "treasury does not hold governance"
  release_multisig policy
  verify_governance_authority "$(release_admin)"
  [[ "$(view_contract "$(contract_address collateral_registry)" pending_lucent_admin | jq -r .)" == null ]] || die "unexpected pending admin"
}
