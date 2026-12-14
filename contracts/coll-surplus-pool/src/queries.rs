use soroban_sdk::{contractimpl, Address, Env};

use crate::{
    accounting, constants, storage, ttl, CollSurplusPool, CollSurplusPoolArgs,
    CollSurplusPoolClient, Error, Reconciliation,
};

#[contractimpl]
impl CollSurplusPool {
    pub fn admin(env: Env) -> Result<Address, Error> {
        storage::read_admin(&env)
    }

    pub fn collateral(env: Env) -> Result<Address, Error> {
        storage::read_collateral(&env)
    }

    pub fn trove_manager(env: Env) -> Result<Address, Error> {
        storage::read_trove_manager(&env)
    }

    pub fn borrower_operations(env: Env) -> Result<Address, Error> {
        storage::read_borrower_operations(&env)
    }

    pub fn branch_manager(env: Env) -> Result<Address, Error> {
        storage::read_branch_manager(&env)
    }

    pub fn roles_bound(env: Env) -> bool {
        storage::roles_are_bound(&env)
    }

    pub fn claimable(env: Env, account: Address) -> i128 {
        storage::read_claimable(&env, &account)
    }

    pub fn total_accounted(env: Env) -> Result<i128, Error> {
        storage::read_total_accounted(&env)
    }

    pub fn actual_balance(env: Env) -> Result<i128, Error> {
        accounting::actual_balance(&env)
    }

    pub fn reconciliation(env: Env) -> Result<Reconciliation, Error> {
        accounting::reconciliation(&env)
    }

    pub fn version(_env: Env) -> u32 {
        constants::CONTRACT_VERSION
    }

    pub fn storage_version(env: Env) -> Result<u32, Error> {
        storage::read_storage_version(&env)
    }

    pub fn extend_ttl(env: Env) {
        ttl::extend_instance_ttl(&env);
    }

    pub fn extend_claim_ttl(env: Env, account: Address) -> Result<(), Error> {
        ttl::extend_claim_ttl(&env, &account)
    }
}
