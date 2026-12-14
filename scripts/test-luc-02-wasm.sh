#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
artifact_dir="$repo_root/target/luc-02-wasm"

mkdir -p "$artifact_dir"

stellar contract build \
  --manifest-path "$repo_root/Cargo.toml" \
  --package active-pool \
  --locked \
  --optimize \
  --out-dir "$artifact_dir"

stellar contract build \
  --manifest-path "$repo_root/Cargo.toml" \
  --package stability-pool \
  --locked \
  --optimize \
  --out-dir "$artifact_dir"

stellar contract build \
  --manifest-path "$repo_root/Cargo.toml" \
  --package star-usd-controller \
  --locked \
  --optimize \
  --out-dir "$artifact_dir"

export LUCENT_ACTIVE_POOL_WASM="$artifact_dir/active_pool.wasm"
export LUCENT_STABILITY_POOL_WASM="$artifact_dir/stability_pool.wasm"
export LUCENT_STAR_USD_CONTROLLER_WASM="$artifact_dir/star_usd_controller.wasm"

cargo test \
  --manifest-path "$repo_root/Cargo.toml" \
  --locked \
  --package borrower-operations \
  --test luc_02_wasm \
  real_wasm_luc_02_checkpoint_preserves_historical_yield \
  -- \
  --ignored \
  --exact \
  --nocapture
