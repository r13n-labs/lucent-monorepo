#!/usr/bin/env bash
# Synchronize browser contract clients from the same optimized Wasm used by E2E.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FRONTEND_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ROOT_DIR="$(cd "$FRONTEND_DIR/.." && pwd)"
E2E_BINDINGS="$ROOT_DIR/e2e/bindings"
OUT_DIR="$FRONTEND_DIR/src/generated/bindings"

if [[ -x "$ROOT_DIR/e2e/scripts/generate-bindings.sh" ]]; then
  if [[ -d "$ROOT_DIR/target/wasm32v1-none/release" ]]; then
    bash "$ROOT_DIR/e2e/scripts/generate-bindings.sh"
  fi
fi

if [[ ! -d "$E2E_BINDINGS" ]]; then
  printf 'error: E2E bindings missing at %s. Build optimized Wasm then run e2e/scripts/generate-bindings.sh\n' "$E2E_BINDINGS" >&2
  exit 1
fi

mkdir -p "$OUT_DIR"
rm -rf "$OUT_DIR"
cp -R "$E2E_BINDINGS" "$OUT_DIR"
printf 'bindings copied to %s\n' "$OUT_DIR"
