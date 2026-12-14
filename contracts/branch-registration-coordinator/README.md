# Branch Registration Coordinator

Minimal Wasm authority used by `CollateralRegistry` to propose and execute an
already-deployed branch record.

The coordinator does not deploy components and does not duplicate Lucent
governance. Every state-changing entrypoint authenticates the registry's
current `lucent_admin`, so the registry's two-step admin transfer applies here
automatically.

Deployment order:

1. Deploy `CollateralRegistry`.
2. Deploy this coordinator with the registry address.
3. Deploy and mutually bind the branch components.
4. Verify the exact Wasm hashes and every configured relationship.
5. Set this contract once as the registry branch factory.
6. Call `propose_branch`, wait through the registry activation delay, then call
   `execute_branch`.

The coordinator stores only the registry address. It reads the current registry
admin for every privileged action, so a completed registry admin transfer needs
no duplicate coordinator configuration. Its nested call supplies the real Wasm
factory authorization expected by the registry; a ledger account cannot
impersonate that invocation.

This contract is upgradeable only through the registry's current admin and the
shared seven-day Wasm timelock.
