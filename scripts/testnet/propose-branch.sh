#!/usr/bin/env bash

# Assigns the registry's set-once coordinator and proposes the exact manifest
# branch. Both actions create future mint authority and require explicit human
# confirmation after read-only verification.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=common.sh
source "$SCRIPT_DIR/common.sh"

require_common_tools
require_deployment_network
require_value ADMIN_SOURCE
[[ -f "$MANIFEST" ]] || die "manifest not found: $MANIFEST"
[[ "${LUCENT_CONFIRM_BRANCH_PROPOSAL:-}" == "yes" ]] || die \
  "review the manifest, then set LUCENT_CONFIRM_BRANCH_PROPOSAL=yes"

ADMIN_ADDRESS="$(manifest_get '.accounts.admin')"
SOURCE_ADDRESS="$(resolve_address "$ADMIN_SOURCE" "${LUCENT_ADMIN_ADDRESS:-}")"
[[ "$SOURCE_ADDRESS" == "$ADMIN_ADDRESS" ]] || die \
  "LUCENT_ADMIN_SOURCE does not match the manifest admin"

REGISTRY="$(contract_address collateral_registry)"
COORDINATOR="$(contract_address branch_registration_coordinator)"
XLM_SAC="$(manifest_get '.assets.native_xlm_sac')"
TROVE_MANAGER="$(contract_address trove_manager)"
TROVE_NFT="$(contract_address trove_nft)"
STABILITY_POOL="$(contract_address stability_pool)"
BORROWER_OPERATIONS="$(contract_address borrower_operations)"
ACTIVE_POOL="$(contract_address active_pool)"
BRANCH_MANAGER="$(contract_address branch_manager)"

# Recover a confirmed one-time factory assignment before full verification.
if [[ "${LUCENT_DEPLOYMENT_MODE:-testnet}" != testnet ]] && ! step_done registration_authority_set; then
  if FACTORY="$(view_contract "$REGISTRY" branch_factory 2>/dev/null)"; then
    [[ "$(printf '%s' "$FACTORY" | jq -r .)" == "$COORDINATOR" ]] || die "registry has a different branch factory"
    mark_step registration_authority_set
  fi
fi
"$SCRIPT_DIR/verify.sh"

invoke_admin_step registration_authority_set "$REGISTRY" set_branch_factory \
  --admin "$ADMIN_ADDRESS" --branch-factory "$COORDINATOR"

BRANCH="$(jq -cn \
  --arg token "$XLM_SAC" --arg tm "$TROVE_MANAGER" --arg nft "$TROVE_NFT" --arg sp "$STABILITY_POOL" \
  --arg bo "$BORROWER_OPERATIONS" --arg ap "$ACTIVE_POOL" --arg bm "$BRANCH_MANAGER" \
  '{token:$token,trove_manager:$tm,trove_nft:$nft,stability_pool:$sp,borrower_operations:$bo,active_pool:$ap,branch_manager:$bm}')"

if ! step_done branch_proposed; then
  if PENDING="$(view_contract "$REGISTRY" pending_branch --token "$XLM_SAC" 2>/dev/null)"; then
    [[ "$(printf '%s' "$PENDING" | jq -cS .branch)" == "$(printf '%s' "$BRANCH" | jq -cS .)" ]] || die "pending branch differs from the reviewed branch"
    log "recovering the exact pending branch proposal"
  else
    invoke_as "$ADMIN_SOURCE" "$COORDINATOR" propose_branch \
      --admin "$ADMIN_ADDRESS" --branch "$BRANCH" >/dev/null
  fi
  manifest_update --argjson branch "$BRANCH" '.branch = $branch | .steps.branch_proposed = true'
fi

"$SCRIPT_DIR/verify.sh"
PENDING="$(view_contract "$REGISTRY" pending_branch --token "$XLM_SAC")"
if [[ "$(printf '%s' "$PENDING" | jq -r '.executable_at')" == \
  "$(printf '%s' "$PENDING" | jq -r '.proposed_at')" ]]; then
  log "initial XLM branch proposed and immediately eligible for activation"
else
  log "branch proposed; activation remains blocked by the registry's 24-hour timelock"
fi
