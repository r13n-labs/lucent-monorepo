# Lucent

Lucent is a Stellar-native collateralized stablecoin protocol. This monorepo contains
its Soroban contracts, bots, frontend, indexer, and end-to-end tests.

## Current Contracts

- `star-usd-controller`: mint/burn policy controller for the `starUSD` Stellar Asset Contract.
- `collateral-registry`: global branch authority, redemption routing, fee decay, and `starUSD` redemption burns.
- `branch-registration-coordinator`: narrow governance adapter for delayed branch proposal and activation; it does not deploy components.
- `xlm-usd-test-oracle`: admin-controlled XLM/USD source and terminal-failure simulator for tests and testnet rehearsals; never a production price feed.
- `borrower-operations`: user entrypoint for opening, adjusting, closing, delegation, and interest batches.
- `branch-manager`: branch risk policy, shutdown, liquidation, normal redemption, and urgent redemption orchestration.
- `trove-manager`: trove, interest, batch-share, stake, and redistribution state engine.
- `sorted-troves`: bounded, branch-local ordering by effective annual interest rate.
- `active-pool`: collateral custody, aggregate debt, interest minting, and yield routing.
- `default-pool`: redistributed collateral and debt awaiting application to troves.
- `stability-pool`: `starUSD` deposits, liquidation offsets, compounded deposits, collateral gains, and interest yield.
- `coll-surplus-pool`: funded per-owner liquidation-surplus custody and claims.
- `shared`: fixed-point math, cross-contract interfaces, common economic types, and upgrade helpers.

Publishing this source does not certify production readiness. Follow the deployment
and operations runbooks, verify the exact deployed artifacts, and complete the
applicable security, economic, network, and upgrade reviews before a release.

## Development

```sh
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
stellar contract build --manifest-path Cargo.toml --locked --optimize
scripts/test-collateral-registry-upgrade.sh
# Full upgrade matrix wrapper (registry real Wasm + unit upgrade filters):
scripts/rehearse-upgrades.sh
```

The contract-assurance workflow runs the same native checks on every push and
pull request, requires reviewed Soroban snapshots, builds all optimized Wasm
artifacts, rejects any artifact above the target network's Wasm size ceiling,
and runs the real CollateralRegistry upgrade rehearsal. It intentionally
performs no funded public-testnet transactions.

The [native-XLM testnet runbook](scripts/testnet/README.md) builds a deterministic
deployment manifest, verifies exact Wasm and one-time bindings, separates
proposal from delayed activation, and exercises real native-XLM custody.

Local JS end-to-end journeys live under [`e2e/`](e2e/README.md). The reversible
public-testnet journeys run through `scripts/testnet/journey-suite.sh` against
a dedicated mock-oracle deployment.

## Documentation

- [Frontend setup](frontend/README.md)
- [Public status page](status/README.md)
- [Indexer setup](subgraph/README.md)
- [Bot setup and operation](bot/README.md)

## License

Lucent code is available under
[MIT](LICENSE). Third-party dependencies retain their own licenses. The bundled
Reflector oracle Wasm retains the [StellarExpert Team MIT notice](contracts/xlm-usd-price-feed/fixtures/mainnet/REFLECTOR-LICENSE)
from the [upstream project](https://github.com/reflector-network/reflector-contract/blob/b006d297ac1a11dbf97de5f74b9e45dac1acb14a/LICENSE).

## Publishing a new repository

Publish a reviewed source snapshot as a new initial commit. Do not copy the old
`.git` directory, local environment files, `.local/`, signer configurations, bot
databases, or generated signing sidecars. Historical deployment manifests and
source/Wasm hashes remain provenance records; they are not references to rewrite
when Git history changes. Bot CI builds the current checkout and needs no private repository access.
