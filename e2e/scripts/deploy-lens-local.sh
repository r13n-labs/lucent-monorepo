#!/usr/bin/env bash
# Deploy the stateless read-only lens (contracts/lucent-lens) next to the protocol contracts
# bootstrapped by bootstrap-local.sh, on the LOCAL Quickstart network only.
#
# The lens has no constructor, no storage and no admin, so there is nothing to bind and nothing to
# hand over. The script prints, and writes to e2e/.local/lens.json, the two values a keeper is
# configured with: LUCENT_LENS_CONTRACT_ID and LUCENT_LENS_WASM_HASH.
#
# Prerequisites: e2e/scripts/bootstrap-local.sh has run (it creates the e2e-admin identity), and
# the optimized Wasm is built (bootstrap-local.sh builds every workspace contract; or run
# `stellar contract build --manifest-path Cargo.toml --locked --optimize`).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
E2E_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ROOT_DIR="$(cd "$E2E_DIR/.." && pwd)"

export PATH="${HOME}/.cargo/bin:${PATH}"

LOCAL_DIR="${E2E_LOCAL_DIR:-$E2E_DIR/.local}"
NETWORK_NAME="${E2E_STELLAR_NETWORK_NAME:-local}"
PASSPHRASE="${E2E_NETWORK_PASSPHRASE:-Standalone Network ; February 2017}"
ADMIN_SOURCE="${E2E_LENS_DEPLOYER:-e2e-admin}"
WASM="${LENS_WASM:-$ROOT_DIR/target/wasm32v1-none/release/lucent_lens.wasm}"

die() { printf 'error: %s\n' "$*" >&2; exit 1; }

# This path deploys with a local identity to a disposable network. Mainnet deployment of the lens
# is an owner decision with its own procedure (see bot/README.md, "Lens reads"); never here.
[[ "$PASSPHRASE" == "Standalone Network ; February 2017" ]] \
  || die "deploy-lens-local.sh only deploys to the local Standalone network"
command -v stellar >/dev/null || die "required command not found: stellar"
command -v jq >/dev/null || die "required command not found: jq"
[[ -f "$WASM" ]] || die "missing Wasm: $WASM (build the workspace first)"
[[ -d "$LOCAL_DIR" ]] || die "no local deployment at $LOCAL_DIR; run bootstrap-local.sh first"

if command -v sha256sum >/dev/null 2>&1; then
  WASM_HASH="$(sha256sum "$WASM" | awk '{print $1}')"
else
  WASM_HASH="$(shasum -a 256 "$WASM" | awk '{print $1}')"
fi

CONTRACT_ID="$(stellar contract deploy \
  --quiet \
  --network "$NETWORK_NAME" \
  --source-account "$ADMIN_SOURCE" \
  --wasm "$WASM")"
CONTRACT_ID="$(printf '%s' "$CONTRACT_ID" | tr -d '"[:space:]')"
[[ "$CONTRACT_ID" =~ ^C[A-Z2-7]{55}$ ]] || die "deploy returned an invalid contract ID: [$CONTRACT_ID]"

jq -n --arg id "$CONTRACT_ID" --arg hash "$WASM_HASH" \
  '{contract_id: $id, wasm_hash: $hash}' >"$LOCAL_DIR/lens.json"

printf 'LUCENT_LENS_CONTRACT_ID=%s\nLUCENT_LENS_WASM_HASH=%s\n' "$CONTRACT_ID" "$WASM_HASH"
