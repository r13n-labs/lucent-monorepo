use soroban_sdk::{contractclient, contracttype, Address, Env};

/// Immutable component addresses registered for one collateral branch.
///
/// This ABI type lives in the shared crate so contracts can call the registry
/// without linking the registry contract Wasm into their own artifact.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Branch {
    pub token: Address,
    pub trove_manager: Address,
    pub trove_nft: Address,
    pub stability_pool: Address,
    pub borrower_operations: Address,
    pub active_pool: Address,
    pub branch_manager: Address,
}

/// Narrow cross-contract interface needed by branch-registration governance.
/// Contract errors are surfaced by the generated client's `try_*` methods.
#[contractclient(name = "CollateralRegistryClient")]
pub trait CollateralRegistryInterface {
    fn lucent_admin(env: Env) -> Address;
    fn branch_factory(env: Env) -> Address;
    fn propose_new_branch(env: Env, branch_factory: Address, branch: Branch);
    fn execute_new_branch(env: Env, branch_factory: Address, token: Address);
}
