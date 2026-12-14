#!/usr/bin/env bash
# Generate TypeScript contract clients from optimized Wasm artifacts.
# Optional: the e2e suite uses a hand-written invoke harness by default.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
E2E_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ROOT_DIR="$(cd "$E2E_DIR/.." && pwd)"
OUT_DIR="$E2E_DIR/bindings"
WASM_DIR="$ROOT_DIR/target/wasm32v1-none/release"

export PATH="${HOME}/.cargo/bin:${PATH}"

die() { printf 'error: %s\n' "$*" >&2; exit 1; }
log() { printf '==> %s\n' "$*" >&2; }

command -v stellar >/dev/null || die "stellar CLI not found"
[[ -d "$WASM_DIR" ]] || die "Wasm dir missing; run stellar contract build --optimize first"

mkdir -p "$OUT_DIR"

for artifact in \
  borrower_operations trove_manager trove_nft stability_pool \
  active_pool branch_manager xlm_usd_test_oracle coll_surplus_pool \
  default_pool collateral_registry star_usd_controller sorted_troves \
  branch_registration_coordinator; do
  wasm="$WASM_DIR/${artifact}.wasm"
  [[ -f "$wasm" ]] || die "missing $wasm"
  dest="$OUT_DIR/${artifact}"
  log "bindings for $artifact"
  rm -rf "$dest"
  stellar contract bindings typescript \
    --wasm "$wasm" \
    --output-dir "$dest"
done

log "bindings written under $OUT_DIR"
