#![no_std]

//! The single borrower-facing branch contract. Validation, delegation, batch
//! configuration, and token movement live in private Rust modules; there is no
//! separately deployed EVM-style helper contract.

mod batches;
mod config;
mod error;
mod events;
mod operations;
mod queries;
mod storage;
mod ttl;
mod types;
mod upgrades;
mod validation;

use soroban_sdk::{contract, contractimpl, panic_with_error, Address, Env, Executable};

pub use error::Error;
pub use events::{
    BatchManagerRegistered, BatchMembershipChanged, BatchParametersUpdated, ComponentsBound,
    DelegateChanged, Initialized,
};
pub use types::Roles;

#[contract]
pub struct BorrowerOperations;

#[contractimpl]
impl BorrowerOperations {
    pub fn __constructor(
        env: Env,
        admin_registry: Address,
        collateral: Address,
        star_usd: Address,
    ) {
        let admin = protocol_shared::governance::initialize(&env, &admin_registry);
        if !matches!(
            admin.executable(),
            Some(Executable::Account) | Some(Executable::Wasm(_))
        ) {
            panic_with_error!(&env, Error::InvalidAdmin);
        }
        if !matches!(collateral.executable(), Some(Executable::StellarAsset))
            || !matches!(star_usd.executable(), Some(Executable::StellarAsset))
            || collateral == star_usd
        {
            panic_with_error!(&env, Error::InvalidAsset);
        }
        storage::initialize(&env, &collateral, &star_usd);
        Initialized {
            collateral,
            star_usd,
            admin,
        }
        .publish(&env);
        ttl::extend_instance(&env);
    }
}

#[cfg(test)]
mod test;

#[contractimpl]
impl BorrowerOperations {
    pub fn admin_registry(env: Env) -> Address {
        protocol_shared::governance::registry(&env)
    }
}
