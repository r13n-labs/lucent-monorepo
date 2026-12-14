# Collateral Registry

The collateral registry is Lucent's global directory of collateral branches
and the authority that atomically synchronizes branch permissions into
`StarUSDController`. Activating a branch is therefore a security-sensitive and
immutable operation, not only configuration management.

## Contract lifecycle

1. Deploy with the `starUSD` Stellar Asset Contract, Lucent admin, and exact
   initial-collateral SAC list as constructor arguments.
2. The admin binds one deployed Wasm branch factory. Normal calls cannot replace
   it.
3. The factory proposes one complete `Branch` value.
4. The same factory activates that exact value. Constructor-listed initial
   collateral is immediately executable and consumes its exemption;
   subsequent collateral waits through the 24-hour delay.
5. The admin can cancel a pending proposal. An activated branch cannot be
   disabled or replaced through a normal call; recovery requires a reviewed,
   timelocked Wasm upgrade.

Emergency response uses branch debt-mint pause rather than role revocation. A
dedicated registry guardian or Lucent admin can pause one branch. To pause all
branches, call `pause_all_branches_batch(authority, start_index,
max_branches)` repeatedly with the returned `next_index` until `end_reached` is
true. Start at index zero and verify every branch afterward: `end_reached`
describes only the requested slice and is not an on-chain assertion about prior
slices. Each call is capped at `MAX_BRANCHES_PER_BATCH` (currently three),
so the operation remains usable without assuming that ten nested Wasm calls fit
one network transaction. The guardian cannot unpause or administer the
registry. The current Lucent admin can unpause one branch or coordinate
`unpause_all_branches_batch` after diagnosis; the registry's nested
authorization keeps this power valid after an admin handover.

Active and pending branches share the `MAX_COLLATERALS` capacity. This limit is
a compile-time resource-safety boundary, exposed through `max_collaterals()` so
deployment tools and frontends do not duplicate it. A new Wasm version can
change the constant, but the new value must be checked against existing state
and Soroban resource limits before deployment.

## Source layout

- `lib.rs` defines the contract and its public Rust exports.
- `admin.rs` contains construction, admin handover, and factory binding.
- `branches.rs` contains branch proposal, activation, and cancellation.
- `emergency.rs` contains single-branch and bounded all-branch pause/unpause
  coordination.
- `queries.rs` contains read-only contract entrypoints.
- `upgrades.rs` contains timelocked Wasm upgrade and TTL entrypoints.
- `auth.rs` and `validation.rs` hold policy checks used by state transitions.
- `storage.rs` is the single storage-compatibility boundary. Its key variants
  are append-only and must never be reordered or reused.
- `types.rs`, `events.rs`, `error.rs`, and `constants.rs` define the stable
  protocol vocabulary.
- `ttl.rs` centralizes instance and code TTL maintenance.

## Upgrade introspection

- `version()` reports the running contract implementation version.
- `storage_version()` reports the initialized storage-layout version. Older
  state that predates this field reports `0` until an explicit migration sets a
  newer version.
- `pending_upgrade()` and `upgrade_timelock()` expose the current seven-day
  upgrade process.

Every upgrade must preserve existing error numbers, event meaning, serialized
public types, and storage-key variant order unless an explicit migration plan
documents and tests the change.

## Verification

Run the focused tests while iterating, followed by the workspace gates:

```sh
cargo test -p collateral-registry
cargo test
cargo clippy --workspace --all-targets -- -D warnings
stellar contract build --optimize --locked
```

Run the real-Wasm upgrade rehearsal separately:

```sh
bash scripts/test-collateral-registry-upgrade.sh
```

The script builds the production registry twice: the normal version 9 and a
test-only version 10 that differs only in its reported implementation version.
It deploys the actual version-9 Wasm in the Soroban host, creates and activates
a branch, executes the timelocked Wasm replacement, and proves that the same
address, storage version, admin, SAC, factory, branch state, and query interface
survive while `version()` changes from `9` to `10`. The legacy-named
`upgrade-rehearsal-v2` Cargo feature exists only for this test and must never
be enabled for a production artifact.

Authorization-sensitive tests include a real mock factory contract invocation;
directly passing the factory address without that invocation must fail.
