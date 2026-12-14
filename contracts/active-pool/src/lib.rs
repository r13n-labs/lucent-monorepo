#![no_std]

//! Custody and aggregate accounting for one Lucent collateral branch.
//!
//! Aggregate interest, batch-management fees, and shutdown are settled here so
//! every trove mutation uses one branch-wide source of debt truth.

mod auth;
mod config;
mod constants;
mod error;
mod events;
mod interest;
mod operations;
mod queries;
mod shutdown;
mod storage;
mod ttl;
mod types;
mod upgrades;
mod validation;

use soroban_sdk::{contract, contractimpl, panic_with_error, Address, Env, Executable};

pub use constants::{CONTRACT_VERSION, STORAGE_VERSION};
pub use error::Error;
pub use events::{
    ActivePoolInitialized, AggregateDebtUpdated, AggregateInterestMinted, BatchFeeMinted,
    CollateralDeposited, CollateralWithdrawn, DebtDecreased, DebtIncreased, PoolRolesBound,
    ShutdownSet,
};
pub use types::{AggregateDebtState, CollateralBalance, PoolRoles};

use crate::events::ActivePoolInitialized as InitializedEvent;

#[contract]
pub struct ActivePool;

#[contractimpl]
impl ActivePool {
    pub fn __constructor(env: Env, admin_registry: Address, collateral_sac: Address) {
        let admin = protocol_shared::governance::initialize(&env, &admin_registry);
        if !validation::is_valid_admin(&admin) {
            panic_with_error!(&env, Error::InvalidAdmin);
        }
        if !matches!(collateral_sac.executable(), Some(Executable::StellarAsset)) {
            panic_with_error!(&env, Error::InvalidCollateralSac);
        }

        storage::initialize(&env, &collateral_sac);
        InitializedEvent {
            collateral_sac,
            admin,
        }
        .publish(&env);
        ttl::extend_instance_ttl(&env);
    }
}

#[cfg(test)]
mod test;

#[contractimpl]
impl ActivePool {
    pub fn admin_registry(env: Env) -> Address {
        protocol_shared::governance::registry(&env)
    }
}
