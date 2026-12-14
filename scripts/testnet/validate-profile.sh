#!/usr/bin/env bash

# Performs local, read-only validation of the reviewed deployment profile.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=common.sh
source "$SCRIPT_DIR/common.sh"

require_command jq
require_command sha256sum
require_testnet
validate_deployment_profile

PROFILE_PATH="$(deployment_profile_repo_path)"
printf 'validated deployment profile: %s\n' "$PROFILE_PATH"
printf 'sha256: %s\n' "$(wasm_hash "$DEPLOYMENT_PROFILE")"
