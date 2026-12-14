# TroveNFT

Branch-local transferable ownership for Lucent troves.

## Lifecycle

- Token ids are the same `u32` ids used by TroveManager and SortedTroves.
- TroveManager mints exactly one NFT when a trove opens.
- Active and Zombie troves retain their NFT.
- Owner close and liquidation burn the NFT atomically with the trove state
  transition.
- `owner_of` is the sole ownership source; TroveManager does not cache an owner
  field.

## Standard interface

The contract implements the Soroban NFT surface from OpenZeppelin Stellar
Contracts v0.7.2: `balance`, `owner_of`, `transfer`, `transfer_from`, token and
operator approvals, and collection/token metadata. The complete released
OpenZeppelin v0.7.2 dependency family is pinned because it targets Soroban SDK
26 without mixing package families.

The collection is intentionally non-enumerable. Applications should discover
troves from events/indexed state, then confirm ownership with `owner_of`.

An approval authorizes only NFT transfer. BorrowerOperations independently
checks the current owner before moving collateral, creating debt, repaying, or
closing.

## Transfer behavior

Transfers preserve trove collateral, debt, status, rate, ordering, pending
rewards, and batch membership. After updating ownership, TroveNFT calls the
permanently bound BorrowerOperations contract in the same transaction to clear
the previous owner's individual interest delegate. If that callback fails,
the transfer reverts atomically.

Like the underlying standard, transfer does not execute a receiver hook. A
user can transfer to an address that cannot later authorize borrower actions;
wallets should warn before sending a trove to an incompatible contract.

## Binding and authorization

The constructor atomically stores the admin and immutable collection metadata.
The admin then binds one TroveManager and one BorrowerOperations contract. This
binding is permanent and succeeds only after TroveManager already reports the
same ownership components. Deployment order is:

1. bind TroveManager with the planned TroveNFT and BorrowerOperations;
2. bind TroveNFT;
3. bind BranchManager;
4. bind BorrowerOperations after every mutual relationship is queryable.

Only the bound TroveManager may call `mint` or `burn`, and Soroban contract
authorization is required. The admin cannot mint or burn troves.

## Metadata

`token_uri(id)` is rendered on-chain, as in Ebisu: TroveNFT reads the trove's
`latest_trove` state (with a batched trove's rate taken from its batch) and
passes it with the current owner to the bound
[renderer](../trove-nft-renderer/README.md), which returns base64 JSON with
the card SVG inline. Nothing is fetched off-chain, and minting does not depend
on the renderer.

`set_renderer` is admin-only, like Ebisu's `updateMetadataNFT`, accepts only a
Wasm contract, emits `renderer_updated`, and affects presentation only.
`renderer()` returns the bound renderer. Until one is set, `token_uri` falls
back to the immutable `base_uri` followed by the token id.

## Storage lifetime and upgrades

Owner and balance records are persistent storage. Lifecycle operations and
reads refresh their TTL; `extend_token_ttl` is a permissionless keeper method.
BorrowerOperations' `extend_trove_ttl` is the preferred keeper entrypoint:
it refreshes the economic record, NFT, optional individual delegate, and active
ordering node together. For batched troves it also refreshes the batch,
member list, and manager configuration on which the trove depends.
Collection instance/code TTL is refreshed by normal calls or `extend_ttl`.

Wasm upgrades use the shared seven-day proposal/cancel/execute state machine.
`version()` identifies the implementation and `storage_version()` identifies
the layout. Any future storage change requires an explicit migration design
and real-Wasm rehearsal before upgrade.

## Verification

```sh
cargo test -p trove-nft
cargo test -p borrower-operations
cargo test
cargo clippy --workspace --all-targets -- -D warnings
stellar contract build --optimize --locked
```

The integration suite is the evidence for mint/burn atomicity and ownership
authority across TroveManager, TroveNFT, BorrowerOperations, and BranchManager.
For deployment compatibility, see the
[testnet runbook](../../scripts/testnet/README.md#reproducible-artifacts).
