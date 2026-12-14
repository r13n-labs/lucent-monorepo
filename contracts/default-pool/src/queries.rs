use soroban_sdk::{contractimpl, Address, Env};

use crate::{
    accounting, constants, storage, DefaultPool, DefaultPoolArgs, DefaultPoolClient, Error,
    Reconciliation,
};

#[contractimpl]
impl DefaultPool {
    pub fn version() -> u32 {
        constants::CONTRACT_VERSION
    }

    pub fn storage_version(env: Env) -> Result<u32, Error> {
        storage::storage_version(&env)
    }

    pub fn admin(env: Env) -> Result<Address, Error> {
        storage::admin(&env)
    }

    pub fn collateral_sac(env: Env) -> Result<Address, Error> {
        storage::collateral_sac(&env)
    }

    pub fn roles_bound(env: Env) -> bool {
        storage::roles_bound(&env)
    }

    pub fn active_pool(env: Env) -> Result<Address, Error> {
        storage::active_pool(&env)
    }

    pub fn trove_manager(env: Env) -> Result<Address, Error> {
        storage::trove_manager(&env)
    }

    pub fn accounted_collateral(env: Env) -> Result<i128, Error> {
        Ok(accounting::reconciliation(&env)?.accounted)
    }

    pub fn debt(env: Env) -> Result<i128, Error> {
        storage::debt(&env)
    }

    pub fn pool_totals(env: Env) -> Result<protocol_shared::pools::PoolTotals, Error> {
        Ok(protocol_shared::pools::PoolTotals {
            debt: Self::debt(env.clone())?,
            collateral: Self::accounted_collateral(env)?,
        })
    }

    pub fn reconciliation(env: Env) -> Result<Reconciliation, Error> {
        accounting::reconciliation(&env)
    }
}
