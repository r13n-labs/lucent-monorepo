# DefaultPool

Branch-local custody for collateral and debt awaiting redistribution to active
troves. Behavior is derived from the pinned Ebisu `DefaultPool.sol`,
`IDefaultPool.sol`, `test-js/PoolsTest.js`, and access-control tests.

## Soroban boundary

The constructor atomically stores an authenticated admin and collateral SAC.
After all peers exist, `bind_roles` permanently binds a matching ActivePool and
TroveManager. Binding verifies that ActivePool identifies this contract as its
DefaultPool, uses the same collateral SAC, and identifies the same
TroveManager.

ActivePool funds this contract before calling `receive_collateral` in one
atomic invocation. TroveManager is the only role allowed to change pending debt
or request a return to ActivePool. Both pools update accounting and real SAC
balances in the same transaction.

Recorded collateral is intentionally distinct from raw SAC balance. Donations
remain unaccounted, while any raw-balance shortfall fails closed.

The seven-day shared Wasm-upgrade timelock and permissionless TTL maintenance
match Lucent's other production contracts. Storage version 1 has no normal
admin transfer, so production must deploy with a durable governance contract.

Interest, stake redistribution, and liquidation calculations belong to
TroveManager; DefaultPool only holds the exact collateral and debt amounts it
is told to custody by authenticated peers.
