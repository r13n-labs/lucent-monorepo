# CollSurplusPool

Branch-local Soroban contract that safeguards collateral owed to trove owners
after liquidations or redemptions.

This is security-critical custody code intended for production use. It accepts
collateral only as integer `i128` SAC base units and never uses floating-point
arithmetic. The branch is not deployment-ready until the integration choices
and testnet checks at the end of this document are complete.

Behavior and tests were derived from the pinned Ebisu `CollSurplusPool.sol`,
`ICollSurplusPool.sol`, `test-js/CollSurplusPool.js`, liquidation tests, and
access-control tests.

## Configuration lifecycle

The constructor atomically stores an authenticated Lucent admin and the branch
collateral SAC. The admin then calls `bind_roles` exactly once after the real
branch contracts exist. Binding verifies distinct live Wasm contracts for:

- `TroveManager`, retained as a state-engine surplus operator;
- `BranchManager`, the liquidation orchestrator that funds and accounts
  surplus in the current flow; and
- `BorrowerOperations`, the protocol entrypoint allowed to relay claims.

No economic entrypoint can succeed before role binding. This two-step lifecycle
avoids a deployment cycle while retaining an atomic, non-replayable constructor;
`bind_roles` is not a public initializer.

Storage version 1 has no normal admin-transfer entrypoint. Production must use
a durable governance or multisig contract address as `admin`; changing that
authority otherwise requires a reviewed, timelocked upgrade and migration.

## Funding and accounting

The liquidation flow transfers collateral from `ActivePool` to this pool
before `BranchManager` calls `account_surplus`. Both calls occur in the same
top-level transaction so a failed accounting call rolls the transfer back
atomically.

Every successful economic call preserves:

```text
sum(user claimable balances) = total_accounted <= actual SAC balance
```

The sum equality follows by construction: every user delta and total delta are
checked and written together. The SAC balance is checked for solvency before
accounting and before and after a claim. Extra tokens sent directly to the pool
remain unaccounted: they neither become claimable nor block legitimate funding.
`reconciliation()` reports actual, accounted, unaccounted, and solvent values.

Claims require both the configured `BorrowerOperations` contract and the
beneficiary to authorize the call. The only transfer destination is that same
beneficiary, so a relayer cannot redirect another user's collateral. State is
cleared before the SAC transfer and the full invocation rolls back on failure.

## Ebisu parity and Soroban differences

Preserved from Ebisu's pinned `CollSurplusPool.sol`:

- only the verified TroveManager or BranchManager may account surplus;
- claimable collateral is recorded per owner and in aggregate;
- only the protocol claim path releases collateral;
- double claims and empty claims fail; and
- the beneficiary receives the exact recorded amount.

Intentional Soroban adaptations:

- a Stellar Asset Contract replaces ERC-20 custody;
- constructor plus one-time role binding replaces proxy initialization and
  avoids circular deployment dependencies;
- beneficiary authorization is required in addition to BorrowerOperations;
- persistent claim entries and instance storage have explicit TTL maintenance;
- typed errors and contract events replace revert strings; and
- checked `i128` arithmetic uses SAC base units.

Ebisu may account users before one later aggregate ActivePool transfer. Lucent
requires funding first, making insolvency unrepresentable after a successful
entrypoint. BranchManager preserves that ordering atomically.

## Upgrades and storage

The admin can propose, cancel, and execute a Wasm upgrade behind the shared
seven-day timelock. `version()` identifies the implementation and
`storage_version()` identifies the layout. Storage-key variants and stored value
types are compatibility boundaries; upgrades require migration review.

Instance/code TTL is extended on state changes and by `extend_ttl`. Each positive
claim lives in persistent storage, is refreshed when updated, and may be refreshed
by a keeper through `extend_claim_ttl`. A successful claim removes its entry.
Production monitoring must track `SurplusAccounted` events and refresh dormant
claim entries before expiry. If a persistent entry is archived, its ledger entry
must be restored before the owner queries or claims it; archival must never be
interpreted as cancellation of the liability recorded in `total_accounted`.

## Acceptance coverage

Tests cover constructor and binding validation, real nested TroveManager auth,
beneficiary and BorrowerOperations auth, exact transfers, double claims,
unfunded accounting, donations, conservation across users, overflow, typed
events, instance and claim TTLs, and upgrade authorization/hash/timelock checks.

Run:

```sh
cargo test -p coll-surplus-pool
cargo clippy -p coll-surplus-pool --all-targets -- -D warnings
```

## Integration choices still open

- The branch deployment manifest must determine and verify the permanent role
  addresses before `bind_roles`.
- The deployed branch must verify the implemented ActivePool-transfer then
  BranchManager-accounting authorization tree.
- Recovery policy for permanently unaccounted donated collateral is deliberately
  omitted; adding one requires a separate governance and accounting decision.
