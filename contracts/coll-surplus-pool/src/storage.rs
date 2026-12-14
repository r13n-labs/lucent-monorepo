use soroban_sdk::{contracttype, Address, Env};

use crate::{constants::STORAGE_VERSION, Error};

/// Storage keys are an upgrade-compatibility boundary. Never rename, reorder,
/// or reuse an existing variant without an explicit migration.
#[contracttype]
#[derive(Clone)]
pub(crate) enum DataKey {
    Collateral,
    TroveManager,
    BorrowerOperations,
    TotalAccounted,
    StorageVersion,
    Claimable(Address),
    BranchManager,
}

pub(crate) fn initialize(env: &Env, collateral: &Address) {
    let storage = env.storage().instance();
    storage.set(&DataKey::Collateral, collateral);
    storage.set(&DataKey::TotalAccounted, &0_i128);
    storage.set(&DataKey::StorageVersion, &STORAGE_VERSION);
}

pub(crate) fn read_admin(env: &Env) -> Result<Address, Error> {
    protocol_shared::governance::admin(env).map_err(|_| Error::InvalidAdminRegistry)
}

pub(crate) fn read_collateral(env: &Env) -> Result<Address, Error> {
    env.storage()
        .instance()
        .get(&DataKey::Collateral)
        .ok_or(Error::NotInitialized)
}

pub(crate) fn read_trove_manager(env: &Env) -> Result<Address, Error> {
    env.storage()
        .instance()
        .get(&DataKey::TroveManager)
        .ok_or(Error::RolesNotBound)
}

pub(crate) fn read_borrower_operations(env: &Env) -> Result<Address, Error> {
    env.storage()
        .instance()
        .get(&DataKey::BorrowerOperations)
        .ok_or(Error::RolesNotBound)
}

pub(crate) fn read_branch_manager(env: &Env) -> Result<Address, Error> {
    env.storage()
        .instance()
        .get(&DataKey::BranchManager)
        .ok_or(Error::RolesNotBound)
}

pub(crate) fn roles_are_bound(env: &Env) -> bool {
    let storage = env.storage().instance();
    storage.has(&DataKey::TroveManager)
        && storage.has(&DataKey::BorrowerOperations)
        && storage.has(&DataKey::BranchManager)
}

pub(crate) fn bind_roles(
    env: &Env,
    trove_manager: &Address,
    borrower_operations: &Address,
    branch_manager: &Address,
) {
    let storage = env.storage().instance();
    storage.set(&DataKey::TroveManager, trove_manager);
    storage.set(&DataKey::BorrowerOperations, borrower_operations);
    storage.set(&DataKey::BranchManager, branch_manager);
}

pub(crate) fn read_total_accounted(env: &Env) -> Result<i128, Error> {
    env.storage()
        .instance()
        .get(&DataKey::TotalAccounted)
        .ok_or(Error::NotInitialized)
}

pub(crate) fn set_total_accounted(env: &Env, amount: i128) {
    env.storage()
        .instance()
        .set(&DataKey::TotalAccounted, &amount);
}

pub(crate) fn read_storage_version(env: &Env) -> Result<u32, Error> {
    env.storage()
        .instance()
        .get(&DataKey::StorageVersion)
        .ok_or(Error::NotInitialized)
}

pub(crate) fn read_claimable(env: &Env, account: &Address) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::Claimable(account.clone()))
        .unwrap_or(0)
}

pub(crate) fn set_claimable(env: &Env, account: &Address, amount: i128) {
    let key = DataKey::Claimable(account.clone());
    if amount == 0 {
        env.storage().persistent().remove(&key);
    } else {
        env.storage().persistent().set(&key, &amount);
    }
}

pub(crate) fn has_claim(env: &Env, account: &Address) -> bool {
    env.storage()
        .persistent()
        .has(&DataKey::Claimable(account.clone()))
}
