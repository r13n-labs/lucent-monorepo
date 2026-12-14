# ActivePool

Soroban custody and aggregate accounting for the active troves of one
Lucent collateral branch. For the first branch, `collateral_sac` is the
network's native-XLM Stellar Asset Contract (SAC).

Behavior and tests were derived from the pinned Ebisu `ActivePool.sol`,
`IActivePool.sol`, `test-js/PoolsTest.js`, and
`test-js/AccessControlTest.js` files.

## Current boundary

This contract owns two authoritative values:

- accounted active collateral, reconciled against its real SAC balance; and
- aggregate recorded active debt, which is accounting only and is not a
  starUSD token balance.

`deposit` combines authorization, the real SAC transfer, and accounting in one
atomic invocation. Unlike Ebisu's separate transfer plus
`accountForReceivedColl` sequence, Lucent exposes no entrypoint that can
increase collateral accounting without receiving tokens.

`withdraw` checks both accounted collateral and the actual SAC balance before
transferring. Direct token donations are reported as `surplus`; they are not
silently credited to borrowers or made withdrawable through normal accounting.

## Authorization

The constructor atomically fixes:

- `admin`; and
- `collateral_sac`.

The admin must authorize construction. A one-time `bind_roles` call then fixes
seven already-deployed Wasm contracts:

- `borrower_operations`: deposits, withdrawals, debt changes, and interest settlement;
- `trove_manager`: collateral redistribution and debt changes;
- `stability_pool`: liquidation collateral withdrawals;
- `default_pool`: deposits;
- `branch_manager`: withdrawals, debt changes, shutdown, and interest settlement;
- `star_usd_controller`: verified mint policy; and
- `interest_router`: destination for the non-Stability-Pool interest share.

Every state-changing protocol call requires the configured operator contract's
Soroban authorization. Deposits additionally require `from` authorization.
No custody or debt operation works before role binding.

Storage version 2 has no normal admin-transfer entrypoint. Production must use
a durable governance or multisig contract address as `admin`; changing that
authority otherwise requires a reviewed, timelocked upgrade and migration.

### Why roles bind after construction

ActivePool and DefaultPool refer to each other. Requiring every peer to be a
live Wasm contract inside both constructors creates a circular deployment
order. Accepting unverified, precomputed addresses instead would make a typo
permanent.

The one-time binding step resolves that cycle without a public initializer:
deploy the contracts with their irreducible constructor state, then bind their
live peer addresses. Production deployment must treat all role bindings and
registry activation as one checked deployment procedure; branch activation
must happen only after every component reports the expected immutable peers.

## Ebisu parity and intentional differences

Preserved behavior:

- the pool holds collateral for active troves;
- recorded collateral is distinct from the raw token balance;
- outgoing collateral and debt mutation are restricted by branch roles;
- collateral and debt decreases cannot underflow; and
- balance and debt updates emit events.

Soroban-native differences:

- native XLM uses its SAC directly; there is no WXLM wrapper;
- all amounts are positive `i128` base units and arithmetic is checked;
- incoming custody is a single real SAC transfer plus accounting operation;
- contract roles use explicit `require_auth` rather than `msg.sender`;
- typed storage keys and events define the compatibility boundary; and
- instance TTL is extended on writes and through permissionless `extend_ttl`.

Wasm upgrades use the same admin-authenticated seven-day timelock as Lucent's
registry and starUSD controller. `propose_upgrade`, `cancel_upgrade`, and
`execute_upgrade` reuse the shared lifecycle implementation; storage keys and
value types must remain compatible or be handled by an explicit migration.

## Aggregate economics

The pool tracks aggregate recorded debt, weighted recorded debt, batch-fee
debt and weight, total user debt taken, and the shutdown timestamp. Trove
changes first settle aggregate interest and batch fees, then update the stored
weights. Interest is minted through `StarUSDController`: the configured share
goes to StabilityPool yield and the remainder to `interest_router`. Upfront
fees use the same interest distribution path. Shutdown settles once and fixes
the final accrual timestamp.

The Stability Pool yield split is cached in ActivePool at binding time.
BranchManager settles interest under the old value and atomically updates this
cache when a timelocked risk change executes. ActivePool never calls back into
BranchManager while accounting for a nested trove mutation, because the
Soroban host forbids active-contract re-entry.

`mint_agg_interest` is the canonical Ebisu-aligned checkpoint name. It takes
an explicit bound-role operator, unlike Ebisu's permissionless no-argument
method. `mint_pending_interest` is a deprecated forwarding selector retained
for one rolling-upgrade window; new callers must not depend on it.

## Acceptance checks

```sh
cargo test -p active-pool
cargo clippy -p active-pool --all-targets -- -D warnings
cargo build -p active-pool --target wasm32v1-none --release
bash scripts/test-luc-02-wasm.sh
```

Tests cover exact SAC transfers, user and role authorization, collateral/debt
conservation, interest and batch accounting through the end-to-end suite,
overdraws, invalid configuration and amounts, typed events, TTL, surplus
reconciliation, and a real nested role-contract withdrawal without
authorization mocking. The separate rehearsal executes optimized ActivePool,
StabilityPool, and StarUSDController Wasm through positive-interest entry and
exit with exact wallet authorization and resource-limit enforcement.
