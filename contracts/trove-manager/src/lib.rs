#![no_std]

//! Trove, batch, ordering, and redistribution state for one Lucent branch.
//!
//! BranchManager owns liquidation and redemption orchestration so this
//! contract remains a deployable, narrowly scoped state engine.

mod auth;
mod batches;
mod config;
mod constants;
mod economics;
mod error;
mod events;
mod mutations;
mod ordering;
mod queries;
mod rewards;
mod storage;
mod ttl;
mod types;
mod upgrades;
mod views;

use soroban_sdk::{contract, contractimpl, panic_with_error, Address, Env, Executable};

pub use constants::{CONTRACT_VERSION, MAX_BATCH_TROVES, STORAGE_VERSION};
pub use error::Error;
pub use events::{Initialized, RolesBound, TroveUpdated};
pub use types::Roles;

#[contract]
pub struct TroveManager;

#[contractimpl]
impl TroveManager {
    pub fn __constructor(env: Env, admin_registry: Address, collateral: Address) {
        let admin = protocol_shared::governance::initialize(&env, &admin_registry);
        if !auth::valid_admin(&admin) {
            panic_with_error!(&env, Error::InvalidAdmin);
        }
        if !matches!(collateral.executable(), Some(Executable::StellarAsset)) {
            panic_with_error!(&env, Error::InvalidCollateral);
        }
        storage::initialize(&env, &collateral);
        Initialized { collateral, admin }.publish(&env);
        ttl::extend_instance(&env);
    }
}

#[contractimpl]
impl TroveManager {
    pub fn admin_registry(env: Env) -> Address {
        protocol_shared::governance::registry(&env)
    }
}
