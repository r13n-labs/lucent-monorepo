#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
LUCENT_DIR="${LUCENT_REPO_PATH:-$ROOT_DIR/..}"
WASM_DIR="$LUCENT_DIR/target/wasm32v1-none/release"
OUT_DIR="$ROOT_DIR/src/shared/stellar/generated"

for artifact in collateral_registry branch_manager trove_manager sorted_troves xlm_usd_test_oracle xlm_usd_price_feed; do
  wasm="$WASM_DIR/$artifact.wasm"
  if [[ ! -f "$wasm" ]]; then
    printf 'missing artifact: %s\n' "$wasm" >&2
    exit 1
  fi
  stellar contract bindings typescript --wasm "$wasm" --output-dir "$OUT_DIR/$artifact"
done

printf 'bindings generated; verify hashes and update src/shared/stellar/generated/provenance.json\n'
