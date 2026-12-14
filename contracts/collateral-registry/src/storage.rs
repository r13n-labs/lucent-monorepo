use soroban_sdk::{contracttype, Address, Env, Vec};

use crate::{
    constants::STORAGE_VERSION,
    error::Error,
    types::{Branch, PendingBranch},
};

/// Instance-storage keys. Variant order is part of the upgrade compatibility
/// contract: never reorder or reuse a variant. Append new keys only.
#[contracttype]
#[derive(Clone)]
enum DataKey {
    StarUSD,
    LucentAdmin,
    BranchFactory,
    Tokens,
    TokenIndex(Address),
    Branch(Address),
    // Reserved legacy keys from the incomplete redemption implementation.
    RedemptionFeeFloor(Address),
    TroveManager(Address),
    BranchManager(Address),
    StabilityPool(Address),
    BorrowerOperations(Address),
    ActivePool(Address),
    BaseRate,
    LastFeeOperationTime,
    PendingLucentAdmin,
    PendingBranch(Address),
    PendingBranchCount,
    BranchActive(Address),
    ComponentToken(Address),
    TroveManagerBranch(Address),
    BranchManagerBranch(Address),
    StabilityPoolBranch(Address),
    BorrowerOperationsBranch(Address),
    ActivePoolBranch(Address),
    StorageVersion,
    // Redemption state was reserved above and becomes active in storage v1.
    // New compatibility keys must still be appended after this point.
    // Initial collateral exemptions were added in storage v2. The list is
    // immutable except that entries are consumed as their branches activate.
    InitialCollaterals,
    // Global pause-only authority added in storage v5.
    PauseGuardian,
}

#[derive(Copy, Clone)]
pub(crate) enum Role {
    TroveManager,
    BranchManager,
    StabilityPool,
    BorrowerOperations,
    ActivePool,
}

pub(crate) fn initialize(
    env: &Env,
    star_usd: &Address,
    lucent_admin: &Address,
    initial_collaterals: &Vec<Address>,
) {
    let storage = env.storage().instance();
    storage.set(&DataKey::StarUSD, star_usd);
    storage.set(&DataKey::LucentAdmin, lucent_admin);
    storage.set(&DataKey::Tokens, &Vec::<Address>::new(env));
    storage.set(&DataKey::PendingBranchCount, &0_u32);
    storage.set(&DataKey::InitialCollaterals, initial_collaterals);
    storage.set(&DataKey::PauseGuardian, lucent_admin);
    storage.set(&DataKey::StorageVersion, &STORAGE_VERSION);
    storage.set(&DataKey::BaseRate, &protocol_shared::troves::RATE_SCALE);
    storage.set(&DataKey::LastFeeOperationTime, &env.ledger().timestamp());
}

pub(crate) fn initial_collaterals(env: &Env) -> Vec<Address> {
    env.storage()
        .instance()
        .get(&DataKey::InitialCollaterals)
        .unwrap_or(Vec::new(env))
}

pub(crate) fn is_initial_collateral(env: &Env, token: &Address) -> bool {
    initial_collaterals(env)
        .iter()
        .any(|initial| initial == *token)
}

/// Permanently consumes an initial-collateral exemption after activation.
/// Constructor validation guarantees uniqueness, so at most one entry is
/// removed. Returning false is safe for upgraded v1 registries, whose initial
/// list defaults to empty and whose branches remain timelocked.
pub(crate) fn consume_initial_collateral(env: &Env, token: &Address) -> bool {
    let initial = initial_collaterals(env);
    let mut remaining = Vec::new(env);
    let mut consumed = false;
    for candidate in initial.iter() {
        if !consumed && candidate == *token {
            consumed = true;
        } else {
            remaining.push_back(candidate);
        }
    }
    if consumed {
        env.storage()
            .instance()
            .set(&DataKey::InitialCollaterals, &remaining);
    }
    consumed
}

pub(crate) fn read_lucent_admin(env: &Env) -> Result<Address, Error> {
    env.storage()
        .instance()
        .get(&DataKey::LucentAdmin)
        .ok_or(Error::NotInitialized)
}

pub(crate) fn read_pending_lucent_admin(env: &Env) -> Result<Address, Error> {
    env.storage()
        .instance()
        .get(&DataKey::PendingLucentAdmin)
        .ok_or(Error::NoPendingLucentAdmin)
}

pub(crate) fn read_pause_guardian(env: &Env) -> Result<Address, Error> {
    Ok(env
        .storage()
        .instance()
        .get(&DataKey::PauseGuardian)
        .unwrap_or(read_lucent_admin(env)?))
}

pub(crate) fn set_pause_guardian(env: &Env, pause_guardian: &Address) {
    env.storage()
        .instance()
        .set(&DataKey::PauseGuardian, pause_guardian);
}

pub(crate) fn transfer_default_pause_guardian(
    env: &Env,
    old_admin: &Address,
    new_admin: &Address,
) -> bool {
    if read_pause_guardian(env).ok().as_ref() != Some(old_admin) {
        return false;
    }
    set_pause_guardian(env, new_admin);
    true
}

pub(crate) fn pending_lucent_admin(env: &Env) -> Option<Address> {
    env.storage().instance().get(&DataKey::PendingLucentAdmin)
}

pub(crate) fn propose_lucent_admin(env: &Env, new_admin: &Address) {
    env.storage()
        .instance()
        .set(&DataKey::PendingLucentAdmin, new_admin);
}

pub(crate) fn accept_lucent_admin(env: &Env, new_admin: &Address) -> Result<Address, Error> {
    let old_admin = read_lucent_admin(env)?;
    let storage = env.storage().instance();
    storage.set(&DataKey::LucentAdmin, new_admin);
    storage.remove(&DataKey::PendingLucentAdmin);
    Ok(old_admin)
}

pub(crate) fn read_star_usd(env: &Env) -> Result<Address, Error> {
    env.storage()
        .instance()
        .get(&DataKey::StarUSD)
        .ok_or(Error::NotInitialized)
}

pub(crate) fn read_branch_factory(env: &Env) -> Result<Address, Error> {
    env.storage()
        .instance()
        .get(&DataKey::BranchFactory)
        .ok_or(Error::BranchFactoryNotSet)
}

pub(crate) fn has_branch_factory(env: &Env) -> bool {
    env.storage().instance().has(&DataKey::BranchFactory)
}

pub(crate) fn set_branch_factory(env: &Env, branch_factory: &Address) {
    env.storage()
        .instance()
        .set(&DataKey::BranchFactory, branch_factory);
}

pub(crate) fn read_tokens(env: &Env) -> Vec<Address> {
    env.storage()
        .instance()
        .get(&DataKey::Tokens)
        .unwrap_or(Vec::new(env))
}

pub(crate) fn has_branch(env: &Env, token: &Address) -> bool {
    env.storage()
        .instance()
        .has(&DataKey::Branch(token.clone()))
}

pub(crate) fn read_branch(env: &Env, token: &Address) -> Result<Branch, Error> {
    env.storage()
        .instance()
        .get(&DataKey::Branch(token.clone()))
        .ok_or(Error::TokenNotRegistered)
}

pub(crate) fn read_token_index(env: &Env, token: &Address) -> Result<u32, Error> {
    env.storage()
        .instance()
        .get(&DataKey::TokenIndex(token.clone()))
        .ok_or(Error::TokenNotRegistered)
}

pub(crate) fn has_pending_branch(env: &Env, token: &Address) -> bool {
    env.storage()
        .instance()
        .has(&DataKey::PendingBranch(token.clone()))
}

pub(crate) fn read_pending_branch(env: &Env, token: &Address) -> Result<PendingBranch, Error> {
    env.storage()
        .instance()
        .get(&DataKey::PendingBranch(token.clone()))
        .ok_or(Error::BranchProposalNotFound)
}

pub(crate) fn pending_branch_count(env: &Env) -> u32 {
    env.storage()
        .instance()
        .get(&DataKey::PendingBranchCount)
        .unwrap_or(0)
}

pub(crate) fn store_pending_branch(env: &Env, pending: &PendingBranch) -> Result<(), Error> {
    let next_count = pending_branch_count(env)
        .checked_add(1)
        .ok_or(Error::ArithmeticOverflow)?;
    let storage = env.storage().instance();
    storage.set(
        &DataKey::PendingBranch(pending.branch.token.clone()),
        pending,
    );
    storage.set(&DataKey::PendingBranchCount, &next_count);
    Ok(())
}

pub(crate) fn remove_pending_branch(env: &Env, token: &Address) -> Result<(), Error> {
    let remaining = pending_branch_count(env)
        .checked_sub(1)
        .ok_or(Error::InvalidRegistryState)?;
    let storage = env.storage().instance();
    storage.remove(&DataKey::PendingBranch(token.clone()));
    storage.set(&DataKey::PendingBranchCount, &remaining);
    Ok(())
}

pub(crate) fn register_branch(env: &Env, branch: &Branch) -> Result<u32, Error> {
    let token = &branch.token;
    let mut tokens = read_tokens(env);
    let index = tokens.len();
    tokens.push_back(token.clone());

    let storage = env.storage().instance();
    storage.set(&DataKey::Tokens, &tokens);
    storage.set(&DataKey::TokenIndex(token.clone()), &index);
    storage.set(&DataKey::Branch(token.clone()), branch);
    storage.set(&DataKey::BranchActive(token.clone()), &true);

    store_component(env, &branch.trove_nft, token);
    store_component_role(env, &branch.trove_manager, token, Role::TroveManager);
    store_component_role(env, &branch.branch_manager, token, Role::BranchManager);
    store_component_role(env, &branch.stability_pool, token, Role::StabilityPool);
    store_component_role(
        env,
        &branch.borrower_operations,
        token,
        Role::BorrowerOperations,
    );
    store_component_role(env, &branch.active_pool, token, Role::ActivePool);
    remove_pending_branch(env, token)?;

    Ok(index)
}

pub(crate) fn branch_active(env: &Env, token: &Address) -> bool {
    env.storage()
        .instance()
        .get(&DataKey::BranchActive(token.clone()))
        .unwrap_or(false)
}

pub(crate) fn component_registered(env: &Env, component: &Address) -> bool {
    env.storage()
        .instance()
        .has(&DataKey::ComponentToken(component.clone()))
}

pub(crate) fn active_role(env: &Env, role: Role, operator: &Address) -> bool {
    let token: Option<Address> = env.storage().instance().get(&role_key(role, operator));
    token
        .map(|branch_token| branch_active(env, &branch_token))
        .unwrap_or(false)
}

/// Returns whether `operator` was permanently registered for `role`.
///
/// Activated branch records are immutable. This compatibility query preserves
/// the original public ABI while reporting the permanent role identity.
pub(crate) fn registered_role(env: &Env, role: Role, operator: &Address) -> bool {
    env.storage().instance().has(&role_key(role, operator))
}

pub(crate) fn storage_version(env: &Env) -> u32 {
    env.storage()
        .instance()
        .get(&DataKey::StorageVersion)
        .unwrap_or(0)
}

pub(crate) fn base_rate(env: &Env) -> Result<i128, Error> {
    env.storage()
        .instance()
        .get(&DataKey::BaseRate)
        .ok_or(Error::NotInitialized)
}

pub(crate) fn set_base_rate(env: &Env, value: i128) {
    env.storage().instance().set(&DataKey::BaseRate, &value);
}

pub(crate) fn last_fee_operation_time(env: &Env) -> Result<u64, Error> {
    env.storage()
        .instance()
        .get(&DataKey::LastFeeOperationTime)
        .ok_or(Error::NotInitialized)
}

pub(crate) fn set_last_fee_operation_time(env: &Env, value: u64) {
    env.storage()
        .instance()
        .set(&DataKey::LastFeeOperationTime, &value);
}

fn store_component_role(env: &Env, component: &Address, token: &Address, role: Role) {
    store_component(env, component, token);
    env.storage()
        .instance()
        .set(&role_key(role, component), token);
}

fn store_component(env: &Env, component: &Address, token: &Address) {
    env.storage()
        .instance()
        .set(&DataKey::ComponentToken(component.clone()), token);
}

fn role_key(role: Role, operator: &Address) -> DataKey {
    match role {
        Role::TroveManager => DataKey::TroveManagerBranch(operator.clone()),
        Role::BranchManager => DataKey::BranchManagerBranch(operator.clone()),
        Role::StabilityPool => DataKey::StabilityPoolBranch(operator.clone()),
        Role::BorrowerOperations => DataKey::BorrowerOperationsBranch(operator.clone()),
        Role::ActivePool => DataKey::ActivePoolBranch(operator.clone()),
    }
}
