#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WASM_DIR="$ROOT_DIR/target/mainnet-fork-wasm"
HARNESS_MANIFEST="$ROOT_DIR/tools/mainnet-fork-tests/Cargo.toml"

stellar contract build \
  --manifest-path "$ROOT_DIR/Cargo.toml" \
  --locked \
  --optimize \
  --out-dir "$WASM_DIR"

LUCENT_WASM_DIR="$WASM_DIR" \
  CARGO_TARGET_DIR="$ROOT_DIR/target/mainnet-fork-tests" \
  cargo test --manifest-path "$HARNESS_MANIFEST" --locked
