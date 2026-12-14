#!/usr/bin/env bash

# Runs the real CollateralRegistry Wasm upgrade rehearsal and package-level
# upgrade control unit tests. Intended for local assurance and optional CI
# extension.

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

log() {
  printf '==> %s\n' "$*" >&2
}

die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

log "real CollateralRegistry Wasm upgrade rehearsal"
bash "$ROOT_DIR/scripts/test-collateral-registry-upgrade.sh"

# Packages that own upgrades.rs (auto-discovered) plus extras that put upgrade
# entrypoints elsewhere but still ship upgrade-named unit tests.
mapfile -t UPGRADE_RS_PACKAGES < <(
  find "$ROOT_DIR/contracts" -name upgrades.rs -print \
    | sed 's|.*/contracts/||; s|/src/upgrades.rs||' \
    | sort -u
)

# star-usd-controller / trove-nft / xlm-usd-price-feed put upgrade APIs in lib.rs.
EXTRAS=(star-usd-controller trove-nft xlm-usd-price-feed)

declare -A SEEN=()
PACKAGES=()
for package in "${UPGRADE_RS_PACKAGES[@]}" "${EXTRAS[@]}"; do
  [[ -n "${SEEN[$package]:-}" ]] && continue
  SEEN[$package]=1
  PACKAGES+=("$package")
done

log "unit upgrade control tests (locked, filter=upgrade, non-zero required)"
for package in "${PACKAGES[@]}"; do
  log "cargo test -p ${package} upgrade"
  # cargo --list prints "name: test"; require at least one match so renames fail closed.
  list_out="$(
    cargo test --manifest-path Cargo.toml --locked --package "$package" upgrade -- --list 2>/dev/null \
      || true
  )"
  count="$(printf '%s\n' "$list_out" | grep -c ': test$' || true)"
  if [[ "${count}" -eq 0 ]]; then
    die "package ${package}: no tests matched filter 'upgrade' (coverage silently dropped)"
  fi
  log "package ${package}: ${count} upgrade test(s)"
  cargo test --manifest-path Cargo.toml --locked --package "$package" upgrade -- --nocapture
done

log "upgrade rehearsal matrix complete (${#PACKAGES[@]} packages + registry real Wasm)"
