# Lucent Development Guidance

Lucent is a Stellar-native collateralized stablecoin protocol implemented with
Soroban contracts.

## Reference implementation

- Ebisu Money is available at `../ebisu-money`.
- The pinned reference commit is
  `9f8194f307e84a3bff42e593e925c2bc9ccdab6b`.
- Treat the Ebisu repository as read-only.
- Use Ebisu to understand protocol behavior, invariants, edge cases, and test
  scenarios. Do not treat its Solidity contract boundaries as requirements.
- Do not copy or closely translate licensed implementation code unless the
  applicable license and permissions have been confirmed.
- Ignore generated and dependency directories in the reference repository,
  including `node_modules`, `out`, `cache`, `cache_hardhat`, and `broadcast`.

## Design rules

- Prefer Stellar and Soroban-native designs over line-by-line EVM ports.
- Keep each change to the smallest complete, testable protocol slice.
- Use explicit authorization and verify real Soroban authorization trees in
  integration tests. `mock_all_auths` is acceptable for narrow unit setup, but
  it is not sufficient evidence for a production authorization flow.
- Use integer base units for token amounts. `starUSD` uses 7 decimal places;
  `1 starUSD = 10_000_000` base units. Never use floating-point arithmetic in
  contracts.
- Define rate precision separately from token precision and use checked,
  documented fixed-point arithmetic.
- Account explicitly for Soroban storage TTL, cross-contract call cost, event
  indexing, and transaction resource limits.
- Preserve existing user changes and avoid unrelated refactors.
- Keep contract and storage versions at `1` until the first mainnet release.
  Identify testnet builds by Git commit and Wasm hash. After mainnet launch,
  bump implementation versions for released upgrades and storage versions only
  for storage migrations. Preserve historical deployment records; see
  `scripts/testnet/README.md` for artifact identification and compatibility.

## Development workflow

Before implementing a protocol feature:

1. Identify the relevant Ebisu source and test files.
2. Write down the behavior and invariants to preserve.
3. Document intentional Soroban differences and unresolved decisions.
4. Define acceptance tests, including failure and authorization cases.
5. Implement the smallest complete slice.
6. Run the relevant crate tests and then the workspace test suite.

Keep research, plans, design notes, reviews, and test evidence in gitignored
`.local/`, mirroring their component paths (for example `.local/docs/`,
`.local/frontend/`, and `.local/bot/docs/`). Cross-protocol notes remain in
`.local/porting/`; new architectural decisions belong in `.local/decisions/`.
Maintain these notes locally and consult them when available. Do not commit
them unless explicitly requested; a fresh checkout may not contain them.

Keep shared documentation to concise READMEs and operating runbooks. Put
essential setup, interface, compatibility, and safety information in the
relevant existing README or runbook so it works without local notes. Do not
add a document for each task.

## JavaScript and TypeScript

- Write source and scripts as `.ts` (preferred) or `.js`. Do not add `.mjs` or `.cjs` files.
- Declare `"type": "module"` in each package's `package.json`. `.ts` and `.js` files then share one
  module system. In such a package `.mjs` is redundant (same module system as `.js`) and is not
  covered by the TypeScript `include` patterns, so it is not typechecked. `.cjs` also brings a
  second, CommonJS module system.
- Packages should run on the Node.js Active LTS release pinned for that package
  (`engines` in `package.json`, the Dockerfile base image and the CI `setup-node` version; for
  `bot/` also `config/stack-pins.json`). Do not target an older line to work around a module issue.
- If a tool seems to need `.mjs` or `.cjs`, use its `.ts` or `.js` config form. If it only accepts
  one of those extensions, that single config file is the exception and carries a one-line comment
  saying why. Register it in the allowlist (`ALLOWED_PATHS`) in `bot/scripts/check-extensions.ts`;
  an unregistered `.mjs` or `.cjs` file fails `npm run check`.
- Use `.ts` for anything that runs in production or touches funds, so it is typechecked.
- The rule applies to new files everywhere. `bot/` is fully converted and enforces it in
  `npm run check`. The existing `.mjs` files in `frontend/scripts`, `subgraph/scripts`,
  `scripts/oracle` and `scripts/mainnet/rehearsal` are legacy: convert them when next touched.

## Verification

- Run a focused test while iterating, for example:
  `cargo test -p collateral-registry`.
- Run `cargo test` before considering a contract change complete.
- For authorization-sensitive behavior, include at least one test that does
  not rely on `mock_all_auths` for the action being verified.
