#![no_std]

//! Branch-local doubly linked ordering by effective annual interest rate.
//!
//! Rates are copied into nodes when TroveManager inserts/reinserts them. This
//! avoids callback cycles and keeps traversal bounded to explicit callers.

use protocol_shared::{
    troves::{OrderingHint, MAX_ANNUAL_INTEREST_RATE},
    upgradeable::{self, PendingUpgrade, UpgradeError},
};
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, Address, BytesN, Env,
    Executable,
};

#[cfg(test)]
mod test;

const CONTRACT_VERSION: u32 = 1;
const STORAGE_VERSION: u32 = 1;
const INSTANCE_TTL_THRESHOLD: u32 = 120_960;
const PERSISTENT_TTL_THRESHOLD: u32 = 2_592_000;

#[contracttype]
#[derive(Clone)]
enum DataKey {
    TroveManager,
    Head,
    Tail,
    Size,
    StorageVersion,
    Node(u32),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
struct Node {
    previous: Option<u32>,
    next: Option<u32>,
    annual_rate: i128,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    NotInitialized = 1,
    InvalidAdmin = 2,
    NotAdmin = 3,
    InvalidTroveManager = 4,
    TroveManagerAlreadyBound = 5,
    TroveManagerNotBound = 6,
    UnauthorizedOperator = 7,
    InvalidRate = 8,
    InvalidOrderingHint = 9,
    TroveAlreadyOrdered = 10,
    TroveNotOrdered = 11,
    ArithmeticOverflow = 12,
    NoPendingUpgrade = 13,
    InvalidUpgradeWasmHash = 14,
    UpgradeTimelockNotElapsed = 15,
    UpgradeArithmeticOverflow = 16,
    InvalidAdminRegistry = 17,
}

#[contract]
pub struct SortedTroves;

fn instance_get<T>(env: &Env, key: &DataKey) -> Result<T, Error>
where
    T: soroban_sdk::TryFromVal<Env, soroban_sdk::Val>,
{
    env.storage()
        .instance()
        .get(key)
        .ok_or(Error::NotInitialized)
}

fn instance_set<T>(env: &Env, key: &DataKey, value: &T)
where
    T: soroban_sdk::IntoVal<Env, soroban_sdk::Val>,
{
    env.storage().instance().set(key, value);
}

fn extend_instance(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(INSTANCE_TTL_THRESHOLD, env.storage().max_ttl());
}

fn extend_node(env: &Env, id: u32) {
    let key = DataKey::Node(id);
    env.storage().persistent().extend_ttl(
        &key,
        PERSISTENT_TTL_THRESHOLD.min(env.storage().max_ttl()),
        env.storage().max_ttl(),
    );
}

fn node(env: &Env, id: u32) -> Result<Node, Error> {
    env.storage()
        .persistent()
        .get(&DataKey::Node(id))
        .ok_or(Error::TroveNotOrdered)
}

fn set_node(env: &Env, id: u32, value: &Node) {
    env.storage().persistent().set(&DataKey::Node(id), value);
    extend_node(env, id);
}

fn require_admin(env: &Env, address: &Address) -> Result<(), Error> {
    if protocol_shared::governance::admin(env).map_err(|_| Error::InvalidAdminRegistry)? != *address
    {
        return Err(Error::NotAdmin);
    }
    address.require_auth();
    Ok(())
}

fn require_trove_manager(env: &Env, operator: &Address) -> Result<(), Error> {
    let expected = env
        .storage()
        .instance()
        .get(&DataKey::TroveManager)
        .ok_or(Error::TroveManagerNotBound)?;
    if *operator != expected {
        return Err(Error::UnauthorizedOperator);
    }
    operator.require_auth();
    Ok(())
}

fn valid_trove(env: &Env, id: u32, rate: i128, hint: &OrderingHint) -> Result<(), Error> {
    let trove = (rate, id);
    match hint.previous_id {
        Some(previous) => {
            let previous_node = node(env, previous)?;
            if previous_node.next != hint.next_id || (previous_node.annual_rate, previous) > trove {
                return Err(Error::InvalidOrderingHint);
            }
        }
        None if instance_get::<Option<u32>>(env, &DataKey::Head)? != hint.next_id => {
            return Err(Error::InvalidOrderingHint);
        }
        None => {}
    }
    match hint.next_id {
        Some(next) => {
            let next_node = node(env, next)?;
            if next_node.previous != hint.previous_id || trove > (next_node.annual_rate, next) {
                return Err(Error::InvalidOrderingHint);
            }
        }
        None if instance_get::<Option<u32>>(env, &DataKey::Tail)? != hint.previous_id => {
            return Err(Error::InvalidOrderingHint);
        }
        None => {}
    }
    Ok(())
}

fn insert_node(env: &Env, id: u32, rate: i128, hint: &OrderingHint) -> Result<(), Error> {
    if env.storage().persistent().has(&DataKey::Node(id)) {
        return Err(Error::TroveAlreadyOrdered);
    }
    if !(0..=MAX_ANNUAL_INTEREST_RATE).contains(&rate)
        || hint.previous_id == Some(id)
        || hint.next_id == Some(id)
    {
        return Err(Error::InvalidRate);
    }
    valid_trove(env, id, rate, hint)?;
    if let Some(previous) = hint.previous_id {
        let mut value = node(env, previous)?;
        value.next = Some(id);
        set_node(env, previous, &value);
    } else {
        instance_set(env, &DataKey::Head, &Some(id));
    }
    if let Some(next) = hint.next_id {
        let mut value = node(env, next)?;
        value.previous = Some(id);
        set_node(env, next, &value);
    } else {
        instance_set(env, &DataKey::Tail, &Some(id));
    }
    set_node(
        env,
        id,
        &Node {
            previous: hint.previous_id,
            next: hint.next_id,
            annual_rate: rate,
        },
    );
    let size = instance_get::<u64>(env, &DataKey::Size)?
        .checked_add(1)
        .ok_or(Error::ArithmeticOverflow)?;
    instance_set(env, &DataKey::Size, &size);
    Ok(())
}

fn remove_node(env: &Env, id: u32) -> Result<Node, Error> {
    let removed = node(env, id)?;
    if let Some(previous) = removed.previous {
        let mut value = node(env, previous)?;
        value.next = removed.next;
        set_node(env, previous, &value);
    } else {
        instance_set(env, &DataKey::Head, &removed.next);
    }
    if let Some(next) = removed.next {
        let mut value = node(env, next)?;
        value.previous = removed.previous;
        set_node(env, next, &value);
    } else {
        instance_set(env, &DataKey::Tail, &removed.previous);
    }
    env.storage().persistent().remove(&DataKey::Node(id));
    let size = instance_get::<u64>(env, &DataKey::Size)?
        .checked_sub(1)
        .ok_or(Error::ArithmeticOverflow)?;
    instance_set(env, &DataKey::Size, &size);
    Ok(removed)
}

#[contractimpl]
impl SortedTroves {
    pub fn __constructor(env: Env, admin_registry: Address) {
        let admin = protocol_shared::governance::initialize(&env, &admin_registry);
        if !matches!(
            admin.executable(),
            Some(Executable::Account) | Some(Executable::Wasm(_))
        ) {
            panic_with_error!(&env, Error::InvalidAdmin);
        }
        instance_set(&env, &DataKey::Head, &Option::<u32>::None);
        instance_set(&env, &DataKey::Tail, &Option::<u32>::None);
        instance_set(&env, &DataKey::Size, &0_u64);
        instance_set(&env, &DataKey::StorageVersion, &STORAGE_VERSION);
        extend_instance(&env);
    }

    pub fn bind_trove_manager(
        env: Env,
        admin: Address,
        trove_manager: Address,
    ) -> Result<(), Error> {
        require_admin(&env, &admin)?;
        if env.storage().instance().has(&DataKey::TroveManager) {
            return Err(Error::TroveManagerAlreadyBound);
        }
        if !matches!(trove_manager.executable(), Some(Executable::Wasm(_)))
            || trove_manager == env.current_contract_address()
        {
            return Err(Error::InvalidTroveManager);
        }
        instance_set(&env, &DataKey::TroveManager, &trove_manager);
        extend_instance(&env);
        Ok(())
    }

    pub fn trove_manager(env: Env) -> Result<Address, Error> {
        env.storage()
            .instance()
            .get(&DataKey::TroveManager)
            .ok_or(Error::TroveManagerNotBound)
    }

    pub fn size(env: Env) -> Result<u64, Error> {
        instance_get(&env, &DataKey::Size)
    }

    pub fn head(env: Env) -> Result<Option<u32>, Error> {
        instance_get(&env, &DataKey::Head)
    }

    pub fn tail(env: Env) -> Result<Option<u32>, Error> {
        instance_get(&env, &DataKey::Tail)
    }

    pub fn previous(env: Env, trove_id: u32) -> Option<u32> {
        node(&env, trove_id).ok().and_then(|value| value.previous)
    }

    pub fn next(env: Env, trove_id: u32) -> Option<u32> {
        node(&env, trove_id).ok().and_then(|value| value.next)
    }

    pub fn contains(env: Env, trove_id: u32) -> bool {
        env.storage().persistent().has(&DataKey::Node(trove_id))
    }

    pub fn insert(
        env: Env,
        operator: Address,
        trove_id: u32,
        annual_rate: i128,
        hint: OrderingHint,
    ) -> Result<(), Error> {
        require_trove_manager(&env, &operator)?;
        insert_node(&env, trove_id, annual_rate, &hint)?;
        extend_instance(&env);
        Ok(())
    }

    pub fn remove(env: Env, operator: Address, trove_id: u32) -> Result<(), Error> {
        require_trove_manager(&env, &operator)?;
        remove_node(&env, trove_id)?;
        extend_instance(&env);
        Ok(())
    }

    pub fn reinsert(
        env: Env,
        operator: Address,
        trove_id: u32,
        annual_rate: i128,
        hint: OrderingHint,
    ) -> Result<(), Error> {
        require_trove_manager(&env, &operator)?;
        remove_node(&env, trove_id)?;
        // Soroban reverts the complete invocation on the returned error, so
        // the removed node cannot be committed without its replacement.
        insert_node(&env, trove_id, annual_rate, &hint)?;
        extend_instance(&env);
        Ok(())
    }

    pub fn version() -> u32 {
        CONTRACT_VERSION
    }

    pub fn storage_version(env: Env) -> Result<u32, Error> {
        instance_get(&env, &DataKey::StorageVersion)
    }

    pub fn admin(env: Env) -> Result<Address, Error> {
        protocol_shared::governance::admin(&env).map_err(|_| Error::InvalidAdminRegistry)
    }

    pub fn extend_ttl(env: Env) {
        extend_instance(&env);
    }

    pub fn extend_node_ttl(env: Env, trove_id: u32) -> Result<(), Error> {
        node(&env, trove_id)?;
        extend_node(&env, trove_id);
        extend_instance(&env);
        Ok(())
    }

    pub fn propose_upgrade(
        env: Env,
        admin: Address,
        new_wasm_hash: BytesN<32>,
    ) -> Result<(), Error> {
        require_admin(&env, &admin)?;
        upgradeable::propose_upgrade(&env, &new_wasm_hash)?;
        Ok(())
    }

    pub fn cancel_upgrade(env: Env, admin: Address) -> Result<(), Error> {
        require_admin(&env, &admin)?;
        upgradeable::cancel_upgrade(&env);
        Ok(())
    }

    pub fn execute_upgrade(
        env: Env,
        admin: Address,
        new_wasm_hash: BytesN<32>,
    ) -> Result<(), Error> {
        require_admin(&env, &admin)?;
        upgradeable::execute_upgrade(&env, &new_wasm_hash)?;
        Ok(())
    }

    pub fn pending_upgrade(env: Env) -> Option<PendingUpgrade> {
        upgradeable::pending_upgrade(&env)
    }

    pub fn upgrade_timelock() -> u64 {
        upgradeable::upgrade_timelock()
    }
}

impl From<UpgradeError> for Error {
    fn from(error: UpgradeError) -> Self {
        match error {
            UpgradeError::NoPendingUpgrade => Self::NoPendingUpgrade,
            UpgradeError::InvalidUpgradeWasmHash => Self::InvalidUpgradeWasmHash,
            UpgradeError::UpgradeTimelockNotElapsed => Self::UpgradeTimelockNotElapsed,
            UpgradeError::ArithmeticOverflow => Self::UpgradeArithmeticOverflow,
        }
    }
}

#[contractimpl]
impl SortedTroves {
    pub fn admin_registry(env: Env) -> Address {
        protocol_shared::governance::registry(&env)
    }
}
