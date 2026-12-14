#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WASM_DIR="$ROOT_DIR/target/mainnet-fork-wasm"
HARNESS_MANIFEST="$ROOT_DIR/tools/mainnet-fork-tests/Cargo.toml"

stellar contract build \
  --manifest-path "$ROOT_DIR/Cargo.toml" \
  --package xlm-usd-price-feed \
  --locked \
  --optimize \
  --out-dir "$WASM_DIR"

LUCENT_XLM_PRICE_FEED_WASM="$WASM_DIR/xlm_usd_price_feed.wasm" \
  CARGO_TARGET_DIR="$ROOT_DIR/target/mainnet-fork-tests" \
  cargo test --manifest-path "$HARNESS_MANIFEST" --locked --test reflector_xlm
