#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
artifact_root="$repo_root/target/upgrade-rehearsal"
v1_dir="$artifact_root/v1"
v2_dir="$artifact_root/v2"

mkdir -p "$v1_dir" "$v2_dir"

stellar contract build \
  --manifest-path "$repo_root/Cargo.toml" \
  --package collateral-registry \
  --locked \
  --optimize \
  --no-default-features \
  --out-dir "$v1_dir"

stellar contract build \
  --manifest-path "$repo_root/Cargo.toml" \
  --package collateral-registry \
  --locked \
  --optimize \
  --features upgrade-rehearsal-v2 \
  --out-dir "$v2_dir"

export LUCENT_COLLATERAL_REGISTRY_V1_WASM="$v1_dir/collateral_registry.wasm"
export LUCENT_COLLATERAL_REGISTRY_V2_WASM="$v2_dir/collateral_registry.wasm"

cargo test \
  --manifest-path "$repo_root/Cargo.toml" \
  --locked \
  --package collateral-registry \
  --test wasm_upgrade \
  real_wasm_upgrade_preserves_address_and_registry_state \
  -- \
  --ignored \
  --exact \
  --nocapture
