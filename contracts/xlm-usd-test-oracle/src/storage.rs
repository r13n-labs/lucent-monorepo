use protocol_shared::price_feed::PriceData;
use soroban_sdk::{contracttype, Address, Env};

use crate::{constants::STORAGE_VERSION, error::Error};

/// Instance-storage keys. Never reorder, rename, or reuse an existing variant
/// across Wasm versions; append new keys only after a migration review.
#[contracttype]
#[derive(Clone)]
enum DataKey {
    Admin,
    XlmSac,
    Price,
    UpdatedAt,
    MaxAge,
    StorageVersion,
    TerminalPrice,
}

pub(crate) fn initialize(
    env: &Env,
    admin: &Address,
    xlm_sac: &Address,
    price: i128,
    updated_at: u64,
    max_age: u64,
) {
    let storage = env.storage().instance();
    storage.set(&DataKey::Admin, admin);
    storage.set(&DataKey::XlmSac, xlm_sac);
    storage.set(&DataKey::Price, &price);
    storage.set(&DataKey::UpdatedAt, &updated_at);
    storage.set(&DataKey::MaxAge, &max_age);
    storage.set(&DataKey::StorageVersion, &STORAGE_VERSION);
}

pub(crate) fn read_admin(env: &Env) -> Result<Address, Error> {
    env.storage()
        .instance()
        .get(&DataKey::Admin)
        .ok_or(Error::NotInitialized)
}

pub(crate) fn read_xlm_sac(env: &Env) -> Result<Address, Error> {
    env.storage()
        .instance()
        .get(&DataKey::XlmSac)
        .ok_or(Error::NotInitialized)
}

pub(crate) fn read_price(env: &Env) -> Result<PriceData, Error> {
    if let Some(price) = terminal_price(env) {
        return Ok(price);
    }
    let storage = env.storage().instance();
    let price = storage.get(&DataKey::Price).ok_or(Error::NotInitialized)?;
    let updated_at = storage
        .get(&DataKey::UpdatedAt)
        .ok_or(Error::NotInitialized)?;
    Ok(PriceData { price, updated_at })
}

pub(crate) fn terminal_price(env: &Env) -> Option<PriceData> {
    env.storage().instance().get(&DataKey::TerminalPrice)
}

pub(crate) fn freeze_price(env: &Env) -> Result<PriceData, Error> {
    let price = read_price(env)?;
    env.storage()
        .instance()
        .set(&DataKey::TerminalPrice, &price);
    Ok(price)
}

pub(crate) fn read_max_age(env: &Env) -> Result<u64, Error> {
    env.storage()
        .instance()
        .get(&DataKey::MaxAge)
        .ok_or(Error::NotInitialized)
}

pub(crate) fn read_storage_version(env: &Env) -> Result<u32, Error> {
    env.storage()
        .instance()
        .get(&DataKey::StorageVersion)
        .ok_or(Error::NotInitialized)
}

pub(crate) fn set_price(env: &Env, price: i128, updated_at: u64) {
    let storage = env.storage().instance();
    storage.set(&DataKey::Price, &price);
    storage.set(&DataKey::UpdatedAt, &updated_at);
}
