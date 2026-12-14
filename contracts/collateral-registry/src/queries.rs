use soroban_sdk::{contractimpl, Address, Env, Vec};

use crate::{
    constants::{BRANCH_ACTIVATION_TIMELOCK_SECONDS, CONTRACT_VERSION, MAX_COLLATERALS},
    error::Error,
    storage::{self, Role},
    types::{Branch, PendingBranch},
    CollateralRegistry, CollateralRegistryArgs, CollateralRegistryClient,
};

#[contractimpl]
impl CollateralRegistry {
    pub fn version() -> u32 {
        CONTRACT_VERSION
    }

    pub fn storage_version(env: Env) -> u32 {
        storage::storage_version(&env)
    }

    pub fn max_collaterals() -> u32 {
        MAX_COLLATERALS
    }

    pub fn branch_activation_timelock() -> u64 {
        BRANCH_ACTIVATION_TIMELOCK_SECONDS
    }

    /// Constructor-committed collateral exemptions that have not yet been
    /// consumed. Once a listed branch activates it disappears permanently.
    pub fn initial_collaterals(env: Env) -> Vec<Address> {
        storage::initial_collaterals(&env)
    }

    pub fn is_initial_collateral(env: Env, token: Address) -> bool {
        storage::is_initial_collateral(&env, &token)
    }

    pub fn lucent_admin(env: Env) -> Result<Address, Error> {
        storage::read_lucent_admin(&env)
    }

    pub fn pending_lucent_admin(env: Env) -> Option<Address> {
        storage::pending_lucent_admin(&env)
    }

    pub fn pause_guardian(env: Env) -> Result<Address, Error> {
        storage::read_pause_guardian(&env)
    }

    pub fn star_usd(env: Env) -> Result<Address, Error> {
        storage::read_star_usd(&env)
    }

    pub fn branch_factory(env: Env) -> Result<Address, Error> {
        storage::read_branch_factory(&env)
    }

    pub fn pending_branch(env: Env, token: Address) -> Result<PendingBranch, Error> {
        storage::read_pending_branch(&env, &token)
    }

    pub fn pending_branch_count(env: Env) -> u32 {
        storage::pending_branch_count(&env)
    }

    pub fn total_collaterals(env: Env) -> u32 {
        storage::read_tokens(&env).len()
    }

    pub fn get_token(env: Env, index: u32) -> Result<Address, Error> {
        storage::read_tokens(&env)
            .get(index)
            .ok_or(Error::InvalidIndex)
    }

    pub fn get_tokens(env: Env) -> Vec<Address> {
        storage::read_tokens(&env)
    }

    pub fn get_token_index(env: Env, token: Address) -> Result<u32, Error> {
        storage::read_token_index(&env, &token)
    }

    pub fn get_branch(env: Env, token: Address) -> Result<Branch, Error> {
        storage::read_branch(&env, &token)
    }

    pub fn is_branch_active(env: Env, token: Address) -> Result<bool, Error> {
        storage::read_branch(&env, &token)?;
        Ok(storage::branch_active(&env, &token))
    }

    pub fn get_trove_manager(env: Env, token: Address) -> Result<Address, Error> {
        Ok(storage::read_branch(&env, &token)?.trove_manager)
    }

    pub fn get_trove_manager_by_index(env: Env, index: u32) -> Result<Address, Error> {
        let token = Self::get_token(env.clone(), index)?;
        Self::get_trove_manager(env, token)
    }

    pub fn get_trove_nft(env: Env, token: Address) -> Result<Address, Error> {
        Ok(storage::read_branch(&env, &token)?.trove_nft)
    }

    pub fn get_trove_nft_by_index(env: Env, index: u32) -> Result<Address, Error> {
        let token = Self::get_token(env.clone(), index)?;
        Self::get_trove_nft(env, token)
    }

    pub fn get_branch_manager(env: Env, token: Address) -> Result<Address, Error> {
        Ok(storage::read_branch(&env, &token)?.branch_manager)
    }

    pub fn get_branch_manager_by_index(env: Env, index: u32) -> Result<Address, Error> {
        let token = Self::get_token(env.clone(), index)?;
        Self::get_branch_manager(env, token)
    }

    pub fn is_trove_manager(env: Env, operator: Address) -> bool {
        storage::active_role(&env, Role::TroveManager, &operator)
    }

    pub fn is_branch_manager(env: Env, operator: Address) -> bool {
        storage::active_role(&env, Role::BranchManager, &operator)
    }

    pub fn is_stability_pool(env: Env, operator: Address) -> bool {
        storage::active_role(&env, Role::StabilityPool, &operator)
    }

    pub fn is_borrower_operations(env: Env, operator: Address) -> bool {
        storage::active_role(&env, Role::BorrowerOperations, &operator)
    }

    pub fn is_active_pool(env: Env, operator: Address) -> bool {
        storage::active_role(&env, Role::ActivePool, &operator)
    }

    pub fn is_registered_trove_manager(env: Env, operator: Address) -> bool {
        storage::registered_role(&env, Role::TroveManager, &operator)
    }

    pub fn is_registered_branch_manager(env: Env, operator: Address) -> bool {
        storage::registered_role(&env, Role::BranchManager, &operator)
    }

    pub fn is_registered_stability_pool(env: Env, operator: Address) -> bool {
        storage::registered_role(&env, Role::StabilityPool, &operator)
    }

    pub fn is_registered_borrower_ops(env: Env, operator: Address) -> bool {
        storage::registered_role(&env, Role::BorrowerOperations, &operator)
    }
}
