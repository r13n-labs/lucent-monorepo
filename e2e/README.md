# Lucent local e2e (Stellar JS SDK)

TypeScript end-to-end journeys that drive real Soroban contracts through
`@stellar/stellar-sdk` on a **local** Stellar Quickstart network.

Journeys:

- **Borrower lifecycle** — open, adjust collateral/debt, change rate, close
- **Stability Pool** — provide, withdraw, claim true/false (time-independent). Yield fairness is `npm run test:time`.
- **Authorization** — non-owner adjust/close rejected with real auth trees
- **Liquidation offset** — SP-funded liquidation, surplus claim, coll gain withdraw
- **Liquidation redistribution** — empty SP → DefaultPool + survivor gains
- **Redemption** — one-iteration `redeem_collateral` under the 100% bootstrap base rate (realistic max fee rejected; uncapped redeem burns with no XLM), then residual close
- **Mint pause** — `pause_minting_debt` blocks open/debt increase; repay + coll deposit still work
- **NFT transfer** — TroveNFT `transfer` flips owner; new owner adjusts, old cannot
- **Interest delegate** — set/remove bounded rate-only delegate; auth negative paths; batch-manager register smoke
- **Shutdown** — disposable only (`npm run test:shutdown` against `.local-shutdown`)

## Prerequisites

| Tool | Notes |
| --- | --- |
| Docker + Compose | Default/CI smoke: `stellar/quickstart:testing` with `--limits unlimited`. Digest pin + testnet limits: `e2e/stack.json` / `docker-compose.assurance.yml`. |
| Stellar CLI **27.0.0** | Same pin as the testnet runbook |
| Rust 1.95 + `wasm32v1-none` | For optimized Wasm build |
| Node.js 20+ | Test runner |
| `jq`, `curl` | Bootstrap script |

```sh
# Install CLI (example)
curl -fsSL -o /tmp/stellar.tgz \
  https://github.com/stellar/stellar-cli/releases/download/v27.0.0/stellar-cli-27.0.0-aarch64-apple-darwin.tar.gz
tar -xzf /tmp/stellar.tgz -C "$HOME/.cargo/bin" stellar
```

## One-shot run

From the repository root:

```sh
# 1. Local network
docker compose -f e2e/docker-compose.yml up -d
e2e/scripts/wait-for-rpc.sh

# 2. Build contracts, deploy, bind, bootstrap admin trove, unpause minting
e2e/scripts/bootstrap-local.sh

# 3. JS journeys
cd e2e
npm ci
npm run test:core
```

Profiles:

```sh
npm run test:harness    # no live network
npm run test:core       # reversible time-independent journeys
npm run test:time       # fails if ledger time cannot advance
npm run test:extended   # batches, recovery/liquidation, INV snapshot
```

Reusing `e2e/.local` is opt-in developer acceleration:

```sh
E2E_REUSE_LOCAL=1 e2e/scripts/bootstrap-local.sh
```

Default compose uses unlimited limits so existing smoke journeys fit. Testnet-shaped limits:

```sh
docker compose -f e2e/docker-compose.yml -f e2e/docker-compose.assurance.yml up -d
```

Irreversible shutdown uses a **separate** deployment directory:

```sh
cd e2e
E2E_LOCAL_DIR="$PWD/.local-shutdown" \
  E2E_DEPLOYMENT="$PWD/.local-shutdown/deployment.json" \
  bash scripts/bootstrap-local.sh
E2E_DEPLOYMENT="$PWD/.local-shutdown/deployment.json" npm run test:shutdown
```

### CI

Workflow: [`.github/workflows/e2e-local.yml`](../.github/workflows/e2e-local.yml).

- Triggers:
  - **pull_request** when the diff touches `e2e/**` or the workflow file
  - **push** to `dev` / `main` with the same path filters
  - **workflow_dispatch** for manual runs
- Steps: rustup/`rust-toolchain.toml` + Stellar CLI 27.0.0 + Node 20 → Docker Quickstart → bootstrap → `npm test`.
- No `continue-on-error` (runs report real pass/fail); no `E2E_SHUTDOWN`.
- Uploads `e2e/.local/` as an artifact on failure.
- Timeout budget: 60 minutes job / 40 minutes for `npm test`.

## Layout

```text
e2e/
  docker-compose.yml      # Quickstart Horizon + Soroban RPC :8000
  scripts/
    wait-for-rpc.sh
    bootstrap-local.sh    # full local deploy + bootstrap
    generate-bindings.sh  # optional TS bindings from Wasm
  src/
    journeys/             # vitest journeys
    harness/              # invoke, fixture, balances, time
  .local/                 # gitignored: keys + deployment.json
```

## Environment

| Variable | Default | Purpose |
| --- | --- | --- |
| `E2E_RPC_URL` | `http://localhost:8000/soroban/rpc` | Soroban RPC |
| `E2E_HORIZON_URL` | `http://localhost:8000` | Horizon |
| `E2E_FRIENDBOT_URL` | `http://localhost:8000/friendbot` | Fund accounts |
| `E2E_NETWORK_PASSPHRASE` | Standalone Network ; February 2017 | Local passphrase |
| `E2E_DEPLOYMENT` | `e2e/.local/deployment.json` | Manifest path |
| `E2E_SKIP_BUILD` | `0` | Set `1` to reuse existing Wasm |
| `E2E_RESUME` | `0` | Set `1` to resume bootstrap manifest |
| `E2E_LOCK_ISSUER` | `0` | Set `1` to permanently lock starUSD issuer |
| `E2E_REUSE_LOCAL` | unset | Opt-in reuse of `e2e/.local` (prints a warning) |
| `E2E_LOCAL_DIR` | `e2e/.local` | Bootstrap output directory (use `.local-shutdown` for SHUT) |
| `E2E_SOROBAN_LIMITS` | `testnet` | Recorded limits profile (`unlimited` is debug-only) |
| `E2E_SHUTDOWN` | unset | Set `1` to enable irreversible branch shutdown journey |

## Bootstrap notes

`bootstrap-local.sh` is a local-only adaptation of `scripts/testnet/deploy.sh` +
propose + activate + bootstrap:

- No human confirmation gates
- Issuer lock skipped by default (repeatable local runs)
- Writes secrets under `e2e/.local/keys/*.secret` for both CLI and JS
- Emits `e2e/.local/deployment.json` consumed by vitest

The mutation client waits for ledger close time to advance before each
simulation. This keeps timestamp-dependent aggregate-interest calls in the
simulated Soroban footprint when the transaction executes in the following
ledger.

## Optional TypeScript bindings

The suite uses a hand-written Soroban invoke harness so journeys stay readable.
To regenerate official bindings for inspection:

```sh
stellar contract build --manifest-path Cargo.toml --locked --optimize
e2e/scripts/generate-bindings.sh
```

## Troubleshooting

| Symptom | Check |
| --- | --- |
| `deployment manifest not found` | Run `bootstrap-local.sh` first |
| Auth / simulation errors on open | Ensure trustlines + funded XLM; nested ActivePool deposit auth |
| Successful simulation then `InvokeHostFunction(Trapped)` | Inspect the failed transaction diagnostics for an out-of-footprint access; mutation clients must simulate after ledger time advances |
| `only one trove` close failure | Bootstrap anchor must remain; open borrower B before closing A |
| Friendbot failures | Wait for Quickstart health; re-run `wait-for-rpc.sh` |
| Wasm missing | `stellar contract build --locked --optimize` |

## Still out of scope (local e2e)

Full batch join/leave/kick/fee settlement, pure-TS deploy replacing bash
bootstrap, and public testnet adapters.
