#!/usr/bin/env bash
# Read back exact one-time bindings before retrying a transaction. Query failure
# never counts as successful recovery; the transaction will still have to pass.

binding_arg() {
  local wanted="$1"
  shift
  while [[ $# -gt 1 ]]; do
    if [[ "$1" == "$wanted" ]]; then printf '%s\n' "$2"; return; fi
    shift
  done
  die "missing binding argument $wanted"
}

binding_equals() {
  local contract="$1" getter="$2" expected="$3" actual
  actual="$(view_contract "$contract" "$getter" 2>/dev/null)" || return 1
  [[ "$(printf '%s' "$actual" | jq -cS .)" == "$(printf '%s' "$expected" | jq -cS .)" ]] || die "$getter already has a different binding"
}

binding_scalar() {
  binding_equals "$1" "$2" "$(jq -cn --arg v "$3" '$v')"
}

binding_matches() {
  local step="$1" contract="$2" value
  shift 2
  case "$step" in
    controller_registry_bound) binding_scalar "$contract" collateral_registry "$(binding_arg --registry "$@")" ;;
    registration_authority_set) binding_scalar "$contract" branch_factory "$(binding_arg --branch-factory "$@")" ;;
    active_pool_bound)
      binding_equals "$contract" roles "$(binding_arg --roles "$@")" || return 1
      binding_scalar "$contract" stability_pool_yield_split "$(binding_arg --stability-pool-yield-split "$@")"
      ;;
    default_pool_bound)
      binding_scalar "$contract" active_pool "$(binding_arg --active-pool "$@")" || return 1
      binding_scalar "$contract" trove_manager "$(binding_arg --trove-manager "$@")"
      ;;
    coll_surplus_pool_bound)
      binding_scalar "$contract" trove_manager "$(binding_arg --trove-manager "$@")" || return 1
      binding_scalar "$contract" borrower_operations "$(binding_arg --borrower-operations "$@")" || return 1
      binding_scalar "$contract" branch_manager "$(binding_arg --branch-manager "$@")"
      ;;
    stability_pool_bound)
      value="$(binding_arg --value "$@")"
      binding_scalar "$contract" branch_manager "$(printf '%s' "$value" | jq -r .branch_manager)" || return 1
      [[ "$(view_contract "$contract" matches_components \
        --active-pool "$(printf '%s' "$value" | jq -r .active_pool)" \
        --trove-manager "$(printf '%s' "$value" | jq -r .trove_manager)" \
        --star-usd-controller "$(printf '%s' "$value" | jq -r .star_usd_controller)" \
        --branch-manager "$(printf '%s' "$value" | jq -r .branch_manager)" | jq -r .)" == true ]] || die "StabilityPool bindings differ"
      ;;
    sorted_troves_bound) binding_scalar "$contract" trove_manager "$(binding_arg --trove-manager "$@")" ;;
    trove_manager_bound|borrower_operations_bound) binding_equals "$contract" roles "$(binding_arg --roles "$@")" ;;
    branch_manager_bound) binding_equals "$contract" roles "$(binding_arg --value "$@")" ;;
    trove_nft_bound)
      value="$(binding_arg --value "$@")"
      binding_scalar "$contract" trove_manager "$(printf '%s' "$value" | jq -r .trove_manager)" || return 1
      binding_scalar "$contract" borrower_operations "$(printf '%s' "$value" | jq -r .borrower_operations)"
      ;;
    trove_nft_renderer_set)
      # Unlike the one-time role getters, `renderer` reads null until set.
      value="$(view_contract "$contract" renderer 2>/dev/null)" || return 1
      [[ "$(printf '%s' "$value" | jq -r .)" != null ]] || return 1
      binding_scalar "$contract" renderer "$(binding_arg --renderer "$@")"
      ;;
    price_feed_branch_bound) binding_scalar "$contract" branch_manager "$(binding_arg --branch-manager "$@")" ;;
    *) die "unsupported recoverable binding: $step" ;;
  esac
}

# Overrides the testnet-only helper for the release flow.
invoke_admin_step() {
  local step="$1" contract="$2"
  shift 2
  if binding_matches "$step" "$contract" "$@"; then
    if ! step_done "$step"; then mark_step "$step"; fi
    log "verified completed binding: $step"
    return
  fi
  step_done "$step" && die "recorded binding $step is missing on chain"
  invoke_as "$ADMIN_SOURCE" "$contract" "$@" >/dev/null
  binding_matches "$step" "$contract" "$@" || die "cannot verify completed binding $step"
  mark_step "$step"
}
