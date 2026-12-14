# starUSD Controller

`StarUSDController` is the privileged mint-policy layer for Lucent's `starUSD`
Stellar Asset Contract (SAC). The SAC owns token balances and standard SEP-41
behavior; this contract decides which protocol operators may mint.

## Contract boundary

The controller:

- stores the Lucent admin and `starUSD` SAC provided to its constructor;
- binds exactly one verified collateral registry;
- stores bounded local minter and burner allowlists that only the bound
  registry can populate during one-way branch activation;
- invokes the SAC's privileged `mint` operation;
- exposes instance-TTL maintenance and seven-day-timelocked Wasm upgrades.

It does not store token balances or implement transfers, approvals, allowances,
or normal burns. Call those standard operations on the SAC.

## Deployment sequence

1. Create the `starUSD` Stellar Asset and obtain its SAC address.
2. Deploy `CollateralRegistry` with the Lucent admin and that SAC address.
3. Deploy `StarUSDController(admin, sac)` with the admin's authorization.
4. Transfer SAC administration to the controller contract.
5. Call `set_collateral_registry(admin, registry)` once.
6. Verify the SAC admin and controller-registry relationship.
7. Verify that issuer authorization, revocation, and clawback flags are off,
   then permanently disable the classic issuer account after proving that it
   has no additional active signers.

The registry-binding call rejects a non-Wasm address, a registry with a
different admin or SAC, or a controller that is not yet the SAC admin. A
successful binding cannot be replaced through the current interface.

The issuer must not be reused as Lucent admin. Changing the SAC admin does not
disable classic issuance by the original issuer, so deployment is incomplete
until the issuer's master weight is zero and no positive-weight signer remains.

## Mint authorization

`mint(operator, to, amount)` performs this flow atomically:

1. reject non-positive amounts;
2. require authorization from `operator`;
3. require `operator` in the controller-local minter allowlist;
4. mint through the SAC admin interface.

The controller deliberately does not call the registry during mint or burn.
Soroban forbids re-entering a contract already on the invocation stack, so a
registry redemption could not safely use dynamic registry callbacks. Branch
activation registers BorrowerOperations and ActivePool as minters and the
required exit contracts as burners in the same atomic transaction. Emergency
debt-mint pause is enforced by branch policy and deliberately does not rewrite
these identities, preserving repayment, liquidation, and interest settlement.
The local vectors are capped for the registry's ten-branch limit.

For contract operators, integration tests must prove the real nested Soroban
authorization tree. `mock_all_auths` alone is not sufficient evidence for this
path.

## Token use

- Use `10_000_000` base units for one `starUSD`.
- Use the SAC token client for transfers, approvals, allowances, and burns.
- User repayments require the holder's authorization to transfer or burn.
- Stability Pool deposits are ordinary SAC transfers, not controller methods.
- Regular Stellar accounts need a trustline before receiving `starUSD`.

## Upgrades and TTL

An admin may propose a non-zero Wasm hash, wait seven days, and execute that
exact hash; a pending proposal may also be canceled. Before registry binding,
authorization uses the constructor admin. After binding, it is checked against
the registry's Lucent admin.

`extend_ttl()` extends the controller's instance storage. Deployment operations
must also monitor and maintain executable and related ledger-entry TTLs. Any
upgrade that changes storage must include a reviewed migration and a real-Wasm
state-preservation rehearsal. `version()` reports implementation version 3;
`storage_version()` reports the permission-bearing storage layout version 2.

## Verification

From the workspace root:

```sh
cargo test -p star-usd-controller
cargo test
```

Before a production release, also run strict Clippy, an optimized Wasm build,
and the applicable deployment and upgrade rehearsals.
