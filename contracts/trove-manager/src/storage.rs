use protocol_shared::troves::{Batch, Trove};
use soroban_sdk::{contracttype, Address, Env, Vec};

use crate::{constants::STORAGE_VERSION, error::Error, types::Roles};

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Collateral,
    Roles,
    StorageVersion,
    NextTroveId,
    ActiveCount,
    TotalStakes,
    StakesSnapshot,
    CollateralSnapshot,
    CollateralPerStake,
    DebtPerStake,
    LastCollateralError,
    LastDebtError,
    LastZombieTrove,
    Trove(u32),
    Batch(Address),
    BatchMembers(Address),
}

pub(crate) fn initialize(env: &Env, collateral: &Address) {
    let instance = env.storage().instance();
    instance.set(&DataKey::Collateral, collateral);
    instance.set(&DataKey::StorageVersion, &STORAGE_VERSION);
    instance.set(&DataKey::NextTroveId, &1_u32);
    instance.set(&DataKey::ActiveCount, &0_u64);
    instance.set(&DataKey::TotalStakes, &0_i128);
    instance.set(&DataKey::StakesSnapshot, &0_i128);
    instance.set(&DataKey::CollateralSnapshot, &0_i128);
    instance.set(&DataKey::CollateralPerStake, &0_i128);
    instance.set(&DataKey::DebtPerStake, &0_i128);
    instance.set(&DataKey::LastCollateralError, &0_i128);
    instance.set(&DataKey::LastDebtError, &0_i128);
    instance.set(&DataKey::LastZombieTrove, &Option::<u32>::None);
}

macro_rules! instance_value {
    ($read:ident, $write:ident, $key:expr, $ty:ty) => {
        pub(crate) fn $read(env: &Env) -> Result<$ty, Error> {
            env.storage()
                .instance()
                .get(&$key)
                .ok_or(Error::NotInitialized)
        }
        pub(crate) fn $write(env: &Env, value: $ty) {
            env.storage().instance().set(&$key, &value);
        }
    };
}

pub(crate) fn admin(env: &Env) -> Result<Address, Error> {
    protocol_shared::governance::admin(env).map_err(|_| Error::InvalidAdminRegistry)
}

pub(crate) fn collateral(env: &Env) -> Result<Address, Error> {
    env.storage()
        .instance()
        .get(&DataKey::Collateral)
        .ok_or(Error::NotInitialized)
}

pub(crate) fn storage_version(env: &Env) -> Result<u32, Error> {
    env.storage()
        .instance()
        .get(&DataKey::StorageVersion)
        .ok_or(Error::NotInitialized)
}
instance_value!(roles, set_roles, DataKey::Roles, Roles);
instance_value!(next_trove_id, set_next_trove_id, DataKey::NextTroveId, u32);
instance_value!(active_count, set_active_count, DataKey::ActiveCount, u64);
instance_value!(total_stakes, set_total_stakes, DataKey::TotalStakes, i128);
instance_value!(
    stakes_snapshot,
    set_stakes_snapshot,
    DataKey::StakesSnapshot,
    i128
);
instance_value!(
    collateral_snapshot,
    set_collateral_snapshot,
    DataKey::CollateralSnapshot,
    i128
);
instance_value!(
    collateral_per_stake,
    set_collateral_per_stake,
    DataKey::CollateralPerStake,
    i128
);
instance_value!(
    debt_per_stake,
    set_debt_per_stake,
    DataKey::DebtPerStake,
    i128
);
instance_value!(
    last_collateral_error,
    set_last_collateral_error,
    DataKey::LastCollateralError,
    i128
);
instance_value!(
    last_debt_error,
    set_last_debt_error,
    DataKey::LastDebtError,
    i128
);
instance_value!(
    last_zombie_trove,
    set_last_zombie_trove,
    DataKey::LastZombieTrove,
    Option<u32>
);

pub(crate) fn roles_bound(env: &Env) -> bool {
    env.storage().instance().has(&DataKey::Roles)
}

pub(crate) fn trove_without_ttl_extension(env: &Env, id: u32) -> Result<Trove, Error> {
    env.storage()
        .persistent()
        .get(&DataKey::Trove(id))
        .ok_or(Error::TroveNotFound)
}

pub(crate) fn trove(env: &Env, id: u32) -> Result<Trove, Error> {
    let key = DataKey::Trove(id);
    let value = trove_without_ttl_extension(env, id)?;
    crate::ttl::extend_persistent(env, &key);
    Ok(value)
}

pub(crate) fn set_trove(env: &Env, trove: &Trove) {
    let key = DataKey::Trove(trove.id);
    env.storage().persistent().set(&key, trove);
    crate::ttl::extend_persistent(env, &key);
}

pub(crate) fn batch(env: &Env, manager: &Address) -> Result<Batch, Error> {
    let key = DataKey::Batch(manager.clone());
    let value = env
        .storage()
        .persistent()
        .get(&key)
        .ok_or(Error::BatchNotFound)?;
    crate::ttl::extend_persistent(env, &key);
    Ok(value)
}

pub(crate) fn has_batch(env: &Env, manager: &Address) -> bool {
    env.storage()
        .persistent()
        .has(&DataKey::Batch(manager.clone()))
}

pub(crate) fn set_batch(env: &Env, batch: &Batch) {
    let key = DataKey::Batch(batch.manager.clone());
    env.storage().persistent().set(&key, batch);
    crate::ttl::extend_persistent(env, &key);
}

pub(crate) fn batch_members(env: &Env, manager: &Address) -> Vec<u32> {
    let key = DataKey::BatchMembers(manager.clone());
    let value = env
        .storage()
        .persistent()
        .get(&key)
        .unwrap_or_else(|| Vec::new(env));
    if env.storage().persistent().has(&key) {
        crate::ttl::extend_persistent(env, &key);
    }
    value
}

pub(crate) fn set_batch_members(env: &Env, manager: &Address, members: &Vec<u32>) {
    let key = DataKey::BatchMembers(manager.clone());
    env.storage().persistent().set(&key, members);
    crate::ttl::extend_persistent(env, &key);
}
