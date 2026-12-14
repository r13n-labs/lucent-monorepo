#![no_std]

//! Pending redistribution collateral and debt for one Lucent branch.

mod accounting;
mod auth;
mod config;
mod constants;
mod error;
mod events;
mod operations;
mod queries;
mod storage;
mod ttl;
mod types;
mod upgrades;

use soroban_sdk::{contract, contractimpl, panic_with_error, Address, Env, Executable};

pub use constants::{CONTRACT_VERSION, STORAGE_VERSION};
pub use error::Error;
pub use events::{
    CollateralReceived, CollateralSent, DebtDecreased, DebtIncreased, DefaultPoolInitialized,
    DefaultPoolRolesBound,
};
pub use types::Reconciliation;

#[contract]
pub struct DefaultPool;

#[contractimpl]
impl DefaultPool {
    pub fn __constructor(env: Env, admin_registry: Address, collateral_sac: Address) {
        let admin = protocol_shared::governance::initialize(&env, &admin_registry);
        if !auth::valid_admin(&admin) {
            panic_with_error!(&env, Error::InvalidAdmin);
        }
        if !matches!(collateral_sac.executable(), Some(Executable::StellarAsset)) {
            panic_with_error!(&env, Error::InvalidCollateralSac);
        }
        storage::initialize(&env, &collateral_sac);
        DefaultPoolInitialized {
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
impl DefaultPool {
    pub fn admin_registry(env: Env) -> Address {
        protocol_shared::governance::registry(&env)
    }
}
