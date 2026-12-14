#![no_std]

//! Admin-controlled XLM/USD oracle for deterministic development and tests.
//!
//! This contract is intentionally not a production price source. It models
//! the normalized interface, timestamps, staleness, authorization, events, and
//! TTL behavior that production adapters must preserve.

mod admin;
mod auth;
mod constants;
mod error;
mod events;
mod queries;
mod storage;
mod ttl;

use soroban_sdk::{contract, contractimpl, panic_with_error, Address, Env, Executable};

pub use constants::{
    CONTRACT_VERSION, MAX_PRICE, MAX_PRICE_AGE_SECONDS, PRICE_DECIMALS, PRICE_SCALE,
    STORAGE_VERSION,
};
pub use error::Error;
pub use events::{PriceFeedFailureReported, PriceFeedInitialized, PriceUpdated};
pub use protocol_shared::price_feed::PriceData;

use crate::events::PriceFeedInitialized as InitializedEvent;

#[contract]
pub struct XlmUsdTestOracle;

#[contractimpl]
impl XlmUsdTestOracle {
    pub fn __constructor(
        env: Env,
        admin: Address,
        xlm_sac: Address,
        initial_price: i128,
        max_age: u64,
    ) {
        if !auth::is_valid_admin(&admin) {
            panic_with_error!(&env, Error::InvalidAdmin);
        }
        if !matches!(xlm_sac.executable(), Some(Executable::StellarAsset)) {
            panic_with_error!(&env, Error::InvalidXlmSac);
        }
        if !constants::is_valid_price(initial_price) {
            panic_with_error!(&env, Error::InvalidPrice);
        }
        if !constants::is_valid_max_age(max_age) {
            panic_with_error!(&env, Error::InvalidMaxAge);
        }

        admin.require_auth();
        let updated_at = env.ledger().timestamp();
        storage::initialize(&env, &admin, &xlm_sac, initial_price, updated_at, max_age);

        InitializedEvent {
            xlm_sac,
            admin,
            initial_price,
            updated_at,
            max_age,
            decimals: PRICE_DECIMALS,
        }
        .publish(&env);
        ttl::extend_instance_ttl(&env);
    }
}

#[cfg(test)]
mod test;
