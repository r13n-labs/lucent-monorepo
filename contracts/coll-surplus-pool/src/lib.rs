#![no_std]

//! Branch-local custody for collateral surplus owed to trove owners.

mod accounting;
mod admin;
mod auth;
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
pub use events::{CollateralClaimed, PoolInitialized, RolesBound, SurplusAccounted};
pub use protocol_shared::upgradeable::PendingUpgrade;
pub use types::Reconciliation;

#[contract]
pub struct CollSurplusPool;

#[contractimpl]
impl CollSurplusPool {
    pub fn __constructor(env: Env, admin_registry: Address, collateral: Address) {
        let admin = protocol_shared::governance::initialize(&env, &admin_registry);
        if !auth::is_valid_admin(&admin) {
            panic_with_error!(&env, Error::InvalidAdmin);
        }
        if !matches!(collateral.executable(), Some(Executable::StellarAsset)) {
            panic_with_error!(&env, Error::InvalidCollateral);
        }

        storage::initialize(&env, &collateral);
        PoolInitialized {
            collateral,
            admin,
            storage_version: STORAGE_VERSION,
        }
        .publish(&env);
        ttl::extend_instance_ttl(&env);
    }
}

#[cfg(test)]
mod test;

#[contractimpl]
impl CollSurplusPool {
    pub fn admin_registry(env: Env) -> Address {
        protocol_shared::governance::registry(&env)
    }
}
