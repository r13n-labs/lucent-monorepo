use soroban_sdk::{contracttype, Address, Env};

use crate::{constants::STORAGE_VERSION, Error};

#[contracttype]
#[derive(Clone)]
enum DataKey {
    CollateralSac,
    ActivePool,
    TroveManager,
    AccountedCollateral,
    Debt,
    StorageVersion,
}

pub(crate) fn initialize(env: &Env, collateral_sac: &Address) {
    let storage = env.storage().instance();
    storage.set(&DataKey::CollateralSac, collateral_sac);
    storage.set(&DataKey::AccountedCollateral, &0_i128);
    storage.set(&DataKey::Debt, &0_i128);
    storage.set(&DataKey::StorageVersion, &STORAGE_VERSION);
}

pub(crate) fn admin(env: &Env) -> Result<Address, Error> {
    protocol_shared::governance::admin(env).map_err(|_| Error::InvalidAdminRegistry)
}

pub(crate) fn collateral_sac(env: &Env) -> Result<Address, Error> {
    env.storage()
        .instance()
        .get(&DataKey::CollateralSac)
        .ok_or(Error::NotInitialized)
}

pub(crate) fn roles_bound(env: &Env) -> bool {
    let storage = env.storage().instance();
    storage.has(&DataKey::ActivePool) && storage.has(&DataKey::TroveManager)
}

pub(crate) fn bind_roles(env: &Env, active_pool: &Address, trove_manager: &Address) {
    let storage = env.storage().instance();
    storage.set(&DataKey::ActivePool, active_pool);
    storage.set(&DataKey::TroveManager, trove_manager);
}

pub(crate) fn active_pool(env: &Env) -> Result<Address, Error> {
    env.storage()
        .instance()
        .get(&DataKey::ActivePool)
        .ok_or(Error::RolesNotBound)
}

pub(crate) fn trove_manager(env: &Env) -> Result<Address, Error> {
    env.storage()
        .instance()
        .get(&DataKey::TroveManager)
        .ok_or(Error::RolesNotBound)
}

pub(crate) fn accounted_collateral(env: &Env) -> Result<i128, Error> {
    env.storage()
        .instance()
        .get(&DataKey::AccountedCollateral)
        .ok_or(Error::NotInitialized)
}

pub(crate) fn set_accounted_collateral(env: &Env, amount: i128) {
    env.storage()
        .instance()
        .set(&DataKey::AccountedCollateral, &amount);
}

pub(crate) fn debt(env: &Env) -> Result<i128, Error> {
    env.storage()
        .instance()
        .get(&DataKey::Debt)
        .ok_or(Error::NotInitialized)
}

pub(crate) fn set_debt(env: &Env, amount: i128) {
    env.storage().instance().set(&DataKey::Debt, &amount);
}

pub(crate) fn storage_version(env: &Env) -> Result<u32, Error> {
    env.storage()
        .instance()
        .get(&DataKey::StorageVersion)
        .ok_or(Error::NotInitialized)
}
