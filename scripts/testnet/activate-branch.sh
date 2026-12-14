#!/usr/bin/env bash

# Activates the exact pending XLM branch once it is executable. Constructor-
# approved initial collateral is immediately executable; later collateral
# additions retain the registry's 24-hour timelock.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=common.sh
source "$SCRIPT_DIR/common.sh"

require_common_tools
require_deployment_network
require_value ADMIN_SOURCE
[[ -f "$MANIFEST" ]] || die "manifest not found: $MANIFEST"
step_done branch_proposed || die "the XLM branch has not been proposed"
[[ "${LUCENT_CONFIRM_BRANCH_ACTIVATION:-}" == "yes" ]] || die \
  "review the pending branch, then set LUCENT_CONFIRM_BRANCH_ACTIVATION=yes"

ADMIN_ADDRESS="$(manifest_get '.accounts.admin')"
SOURCE_ADDRESS="$(resolve_address "$ADMIN_SOURCE" "${LUCENT_ADMIN_ADDRESS:-}")"
[[ "$SOURCE_ADDRESS" == "$ADMIN_ADDRESS" ]] || die \
  "LUCENT_ADMIN_SOURCE does not match the manifest admin"

if ! step_done branch_activated; then
  REGISTRY="$(contract_address collateral_registry)"
  COORDINATOR="$(contract_address branch_registration_coordinator)"
  XLM_SAC="$(manifest_get '.assets.native_xlm_sac')"
  EXPECTED_BRANCH="$(jq -c '.branch' "$MANIFEST")"
  [[ "$EXPECTED_BRANCH" != "null" ]] || die "manifest does not contain the proposed branch"

  # Recover only the exact atomic state produced by a successful activation.
  # A registered-but-disabled or differently configured branch remains a hard
  # failure and is never papered over by changing the local manifest.
  if ACTIVE_RESULT="$(view_contract "$REGISTRY" is_branch_active --token "$XLM_SAC" 2>/dev/null)"; then
    [[ "$(printf '%s' "$ACTIVE_RESULT" | jq -r '.')" == "true" ]] || die \
      "the XLM branch is registered but not active"
    ACTUAL_BRANCH="$(view_contract "$REGISTRY" get_branch --token "$XLM_SAC")"
    [[ "$(printf '%s' "$ACTUAL_BRANCH" | jq -Sc .)" == \
      "$(printf '%s' "$EXPECTED_BRANCH" | jq -Sc .)" ]] || die \
      "active XLM branch differs from the reviewed manifest"
    [[ "$(view_contract "$REGISTRY" total_collaterals | jq -r '.')" == "1" ]] || die \
      "registry contains an unexpected number of active branches"
    [[ "$(view_contract "$REGISTRY" get_token --index 0 | jq -r '.')" == "$XLM_SAC" ]] || die \
      "XLM is not the registry's first collateral"
    [[ "$(view_contract "$REGISTRY" initial_collaterals | jq -Sc .)" == "[]" ]] || die \
      "initial collateral exemptions were not fully consumed"
    [[ "$(view_contract "$REGISTRY" is_initial_collateral --token "$XLM_SAC" | jq -r '.')" == "false" ]] || die \
      "the XLM initial-collateral exemption remains active"
    if view_contract "$REGISTRY" pending_branch --token "$XLM_SAC" >/dev/null 2>&1; then
      die "XLM is both active and pending"
    fi
    RECOVERY_MANIFEST="$(mktemp "${MANIFEST}.activation-recovery.XXXXXX")"
    trap 'rm -f "$RECOVERY_MANIFEST"' EXIT
    jq '.steps.branch_activated = true' "$MANIFEST" >"$RECOVERY_MANIFEST"
    LUCENT_MANIFEST="$RECOVERY_MANIFEST" "$SCRIPT_DIR/verify.sh"
    rm -f "$RECOVERY_MANIFEST"
    trap - EXIT
    mark_step branch_activated
    log "recovered completed native-XLM activation into the manifest"
  else
    "$SCRIPT_DIR/verify.sh"
    invoke_as "$ADMIN_SOURCE" "$COORDINATOR" execute_branch \
      --admin "$ADMIN_ADDRESS" --token "$XLM_SAC" >/dev/null
    mark_step branch_activated
  fi
fi

"$SCRIPT_DIR/verify.sh"
log "native-XLM branch activated"
