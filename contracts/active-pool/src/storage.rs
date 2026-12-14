use soroban_sdk::{contracttype, Address, Env};

use crate::{constants::STORAGE_VERSION, error::Error, types::PoolRoles};

/// Instance-storage schema. Never reorder, rename, or reuse an existing
/// variant across Wasm versions; append keys only after a migration review.
#[contracttype]
#[derive(Clone)]
enum DataKey {
    CollateralSac,
    Roles,
    AccountedCollateral,
    Debt,
    StorageVersion,
    WeightedDebtSum,
    LastDebtUpdateAt,
    BatchManagementFees,
    WeightedBatchManagementFeeSum,
    LastBatchFeeUpdateAt,
    TotalDebtTaken,
    ShutdownAt,
    StabilityPoolYieldSplit,
}

pub(crate) fn initialize(env: &Env, collateral_sac: &Address) {
    let storage = env.storage().instance();
    storage.set(&DataKey::CollateralSac, collateral_sac);
    storage.set(&DataKey::AccountedCollateral, &0_i128);
    storage.set(&DataKey::Debt, &0_i128);
    storage.set(&DataKey::WeightedDebtSum, &0_i128);
    storage.set(&DataKey::LastDebtUpdateAt, &env.ledger().timestamp());
    storage.set(&DataKey::BatchManagementFees, &0_i128);
    storage.set(&DataKey::WeightedBatchManagementFeeSum, &0_i128);
    storage.set(&DataKey::LastBatchFeeUpdateAt, &env.ledger().timestamp());
    storage.set(&DataKey::TotalDebtTaken, &0_i128);
    storage.set(&DataKey::ShutdownAt, &Option::<u64>::None);
    storage.set(&DataKey::StorageVersion, &STORAGE_VERSION);
}

pub(crate) fn read_admin(env: &Env) -> Result<Address, Error> {
    protocol_shared::governance::admin(env).map_err(|_| Error::InvalidAdminRegistry)
}

pub(crate) fn read_collateral_sac(env: &Env) -> Result<Address, Error> {
    env.storage()
        .instance()
        .get(&DataKey::CollateralSac)
        .ok_or(Error::NotInitialized)
}

pub(crate) fn has_roles(env: &Env) -> bool {
    env.storage().instance().has(&DataKey::Roles)
}

pub(crate) fn read_roles(env: &Env) -> Result<PoolRoles, Error> {
    env.storage()
        .instance()
        .get(&DataKey::Roles)
        .ok_or(Error::RolesNotBound)
}

pub(crate) fn set_roles(env: &Env, roles: &PoolRoles) {
    env.storage().instance().set(&DataKey::Roles, roles);
}

pub(crate) fn read_accounted_collateral(env: &Env) -> Result<i128, Error> {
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

pub(crate) fn read_debt(env: &Env) -> Result<i128, Error> {
    env.storage()
        .instance()
        .get(&DataKey::Debt)
        .ok_or(Error::NotInitialized)
}

pub(crate) fn set_debt(env: &Env, amount: i128) {
    env.storage().instance().set(&DataKey::Debt, &amount);
}

pub(crate) fn weighted_debt_sum(env: &Env) -> Result<i128, Error> {
    env.storage()
        .instance()
        .get(&DataKey::WeightedDebtSum)
        .ok_or(Error::NotInitialized)
}

pub(crate) fn set_weighted_debt_sum(env: &Env, amount: i128) {
    env.storage()
        .instance()
        .set(&DataKey::WeightedDebtSum, &amount);
}

pub(crate) fn last_debt_update_at(env: &Env) -> Result<u64, Error> {
    env.storage()
        .instance()
        .get(&DataKey::LastDebtUpdateAt)
        .ok_or(Error::NotInitialized)
}

pub(crate) fn set_last_debt_update_at(env: &Env, timestamp: u64) {
    env.storage()
        .instance()
        .set(&DataKey::LastDebtUpdateAt, &timestamp);
}

pub(crate) fn batch_management_fees(env: &Env) -> Result<i128, Error> {
    env.storage()
        .instance()
        .get(&DataKey::BatchManagementFees)
        .ok_or(Error::NotInitialized)
}

pub(crate) fn set_batch_management_fees(env: &Env, amount: i128) {
    env.storage()
        .instance()
        .set(&DataKey::BatchManagementFees, &amount);
}

pub(crate) fn weighted_batch_management_fee_sum(env: &Env) -> Result<i128, Error> {
    env.storage()
        .instance()
        .get(&DataKey::WeightedBatchManagementFeeSum)
        .ok_or(Error::NotInitialized)
}

pub(crate) fn set_weighted_batch_management_fee_sum(env: &Env, amount: i128) {
    env.storage()
        .instance()
        .set(&DataKey::WeightedBatchManagementFeeSum, &amount);
}

pub(crate) fn last_batch_fee_update_at(env: &Env) -> Result<u64, Error> {
    env.storage()
        .instance()
        .get(&DataKey::LastBatchFeeUpdateAt)
        .ok_or(Error::NotInitialized)
}

pub(crate) fn set_last_batch_fee_update_at(env: &Env, timestamp: u64) {
    env.storage()
        .instance()
        .set(&DataKey::LastBatchFeeUpdateAt, &timestamp);
}

pub(crate) fn total_debt_taken(env: &Env) -> Result<i128, Error> {
    env.storage()
        .instance()
        .get(&DataKey::TotalDebtTaken)
        .ok_or(Error::NotInitialized)
}

pub(crate) fn set_total_debt_taken(env: &Env, amount: i128) {
    env.storage()
        .instance()
        .set(&DataKey::TotalDebtTaken, &amount);
}

pub(crate) fn shutdown_at(env: &Env) -> Result<Option<u64>, Error> {
    env.storage()
        .instance()
        .get(&DataKey::ShutdownAt)
        .ok_or(Error::NotInitialized)
}

pub(crate) fn set_shutdown_at(env: &Env, timestamp: Option<u64>) {
    env.storage()
        .instance()
        .set(&DataKey::ShutdownAt, &timestamp);
}

pub(crate) fn stability_pool_yield_split(env: &Env) -> Result<i128, Error> {
    env.storage()
        .instance()
        .get(&DataKey::StabilityPoolYieldSplit)
        .ok_or(Error::InvalidRiskParameters)
}

pub(crate) fn set_stability_pool_yield_split(env: &Env, value: i128) {
    env.storage()
        .instance()
        .set(&DataKey::StabilityPoolYieldSplit, &value);
}

pub(crate) fn read_storage_version(env: &Env) -> Result<u32, Error> {
    env.storage()
        .instance()
        .get(&DataKey::StorageVersion)
        .ok_or(Error::NotInitialized)
}
