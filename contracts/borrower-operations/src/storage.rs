use protocol_shared::troves::{InterestBatchManager, InterestDelegate};
use soroban_sdk::{contracttype, Address, Env};

use crate::{error::Error, ttl, types::Roles};

pub const CONTRACT_VERSION: u32 = 1;
pub const STORAGE_VERSION: u32 = 1;

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Collateral,
    StarUsd,
    Roles,
    StorageVersion,
    Delegate(u32),
    BatchManager(Address),
}

pub(crate) fn initialize(env: &Env, collateral: &Address, star_usd: &Address) {
    let instance = env.storage().instance();
    instance.set(&DataKey::Collateral, collateral);
    instance.set(&DataKey::StarUsd, star_usd);
    instance.set(&DataKey::StorageVersion, &STORAGE_VERSION);
}

fn instance<T>(env: &Env, key: &DataKey) -> Result<T, Error>
where
    T: soroban_sdk::TryFromVal<Env, soroban_sdk::Val>,
{
    env.storage()
        .instance()
        .get(key)
        .ok_or(Error::NotInitialized)
}

pub(crate) fn admin(env: &Env) -> Result<Address, Error> {
    protocol_shared::governance::admin(env).map_err(|_| Error::InvalidAdminRegistry)
}

pub(crate) fn collateral(env: &Env) -> Result<Address, Error> {
    instance(env, &DataKey::Collateral)
}

pub(crate) fn star_usd(env: &Env) -> Result<Address, Error> {
    instance(env, &DataKey::StarUsd)
}

pub(crate) fn roles(env: &Env) -> Result<Roles, Error> {
    instance(env, &DataKey::Roles).map_err(|_| Error::ComponentsNotBound)
}

pub(crate) fn roles_bound(env: &Env) -> bool {
    env.storage().instance().has(&DataKey::Roles)
}

pub(crate) fn set_roles(env: &Env, roles: &Roles) {
    env.storage().instance().set(&DataKey::Roles, roles);
}

pub(crate) fn storage_version(env: &Env) -> Result<u32, Error> {
    instance(env, &DataKey::StorageVersion)
}

pub(crate) fn delegate(env: &Env, trove_id: u32) -> Option<InterestDelegate> {
    let key = DataKey::Delegate(trove_id);
    let value = env.storage().persistent().get(&key);
    if value.is_some() {
        ttl::extend_persistent(env, &key);
    }
    value
}

pub(crate) fn set_delegate(env: &Env, trove_id: u32, value: Option<InterestDelegate>) {
    let key = DataKey::Delegate(trove_id);
    match value {
        Some(delegate) => {
            env.storage().persistent().set(&key, &delegate);
            ttl::extend_persistent(env, &key);
        }
        None => env.storage().persistent().remove(&key),
    }
}

pub(crate) fn batch_manager(env: &Env, manager: &Address) -> Option<InterestBatchManager> {
    let key = DataKey::BatchManager(manager.clone());
    let value = env.storage().persistent().get(&key);
    if value.is_some() {
        ttl::extend_persistent(env, &key);
    }
    value
}

pub(crate) fn set_batch_manager(env: &Env, value: &InterestBatchManager) {
    let key = DataKey::BatchManager(value.manager.clone());
    env.storage().persistent().set(&key, value);
    ttl::extend_persistent(env, &key);
}
