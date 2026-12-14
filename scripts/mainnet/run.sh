#!/usr/bin/env bash
# Internal dispatcher. Public entrypoints select a fixed phase.
set -euo pipefail
PHASE="$1"
shift
case "$PHASE" in deploy|verify|activate-branch|bootstrap-branch|handover-admin|launch) ;; *) exit 2 ;; esac

# Load once, so nested verification and recovery-manifest overrides are not
# overwritten by a second sourcing of the operator's environment file.
if [[ -n "${LUCENT_ENV_FILE:-}" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "$LUCENT_ENV_FILE"
  set +a
  unset LUCENT_ENV_FILE
fi
export LUCENT_DEPLOYMENT_MODE=mainnet
if [[ "${1:-}" == "--rehearsal" ]]; then
  export LUCENT_DEPLOYMENT_MODE=rehearsal
  export LUCENT_ALLOW_DIRTY=1
  shift
fi
[[ $# == 0 ]] || { echo "usage: $PHASE.sh [--rehearsal]" >&2; exit 2; }
export LUCENT_NETWORK="${LUCENT_NETWORK:-public}"
export LUCENT_RELEASE_PHASE="$PHASE"
export LUCENT_MANIFEST="${LUCENT_MANIFEST:-deployments/mainnet-xlm.json}"
export LUCENT_DEPLOYMENT_PROFILE="${LUCENT_DEPLOYMENT_PROFILE:-config/branches/mainnet-xlm-reflector-redstone.json}"
export LUCENT_HORIZON_URL="${LUCENT_HORIZON_URL:-https://horizon.stellar.org}"
source "$(cd "$(dirname "${BASH_SOURCE[0]}")/../testnet" && pwd)/common.sh"
require_common_tools
require_release_inputs

# Serialize writes to a deployment manifest. Verification itself is read-only.
if [[ "$PHASE" != "verify" ]]; then
  mkdir -p "$(dirname "$MANIFEST")"
  LOCK="${MANIFEST}.lock"
  mkdir "$LOCK" 2>/dev/null || die "deployment locked at $LOCK; check its pid before removing a stale lock"
  printf '%s\n' "$$" >"$LOCK/pid"
  trap 'rm -f "$LOCK/pid"; rmdir "$LOCK"' EXIT
fi
case "$PHASE" in
  activate-branch)
    [[ "${LUCENT_CONFIRM_BRANCH_ACTIVATION:-}" == yes ]] || die "set LUCENT_CONFIRM_BRANCH_ACTIVATION=yes after review"
    export LUCENT_CONFIRM_BRANCH_PROPOSAL=yes
    # An interrupted activation must go directly to its exact-state recovery.
    if ! step_done branch_proposed; then bash "$SCRIPT_DIR/propose-branch.sh"; fi
    bash "$SCRIPT_DIR/activate-branch.sh"
    ;;
  launch) bash "$ROOT_DIR/scripts/mainnet/launch-impl.sh" ;;
  handover-admin) bash "$ROOT_DIR/scripts/mainnet/handover-impl.sh" ;;
  *) bash "$SCRIPT_DIR/$PHASE.sh" ;;
esac

# The manifest lock remains held through paid TTL extension and readback.
case "$PHASE" in
  deploy) release_ttl extend --phase deploy ;;
  bootstrap-branch) release_ttl extend --phase bootstrap ;;
esac
