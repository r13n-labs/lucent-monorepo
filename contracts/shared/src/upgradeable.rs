use soroban_sdk::{contractevent, contracttype, BytesN, Env};

pub const UPGRADE_TIMELOCK_SECONDS: u64 = 7 * 24 * 60 * 60;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingUpgrade {
    pub wasm_hash: BytesN<32>,
    pub proposed_at: u64,
}

#[contracttype]
#[derive(Clone)]
enum UpgradeableDataKey {
    PendingUpgrade,
}

#[contractevent(topics = ["upgrade", "propose"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UpgradeProposed {
    #[topic]
    pub wasm_hash: BytesN<32>,
    pub proposed_at: u64,
}

#[contractevent(topics = ["upgrade", "cancel"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UpgradeCanceled {}

#[contractevent(topics = ["upgrade", "execute"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UpgradeExecuted {
    #[topic]
    pub wasm_hash: BytesN<32>,
}

#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum UpgradeError {
    NoPendingUpgrade,
    InvalidUpgradeWasmHash,
    UpgradeTimelockNotElapsed,
    ArithmeticOverflow,
}

pub fn propose_upgrade(env: &Env, wasm_hash: &BytesN<32>) -> Result<(), UpgradeError> {
    if is_zero_hash(env, wasm_hash) {
        return Err(UpgradeError::InvalidUpgradeWasmHash);
    }

    let pending = PendingUpgrade {
        wasm_hash: wasm_hash.clone(),
        proposed_at: env.ledger().timestamp(),
    };

    env.storage()
        .instance()
        .set(&UpgradeableDataKey::PendingUpgrade, &pending);
    UpgradeProposed {
        wasm_hash: wasm_hash.clone(),
        proposed_at: pending.proposed_at,
    }
    .publish(env);

    Ok(())
}

pub fn cancel_upgrade(env: &Env) {
    env.storage()
        .instance()
        .remove(&UpgradeableDataKey::PendingUpgrade);
    UpgradeCanceled {}.publish(env);
}

pub fn execute_upgrade(env: &Env, wasm_hash: &BytesN<32>) -> Result<(), UpgradeError> {
    let pending = pending_upgrade(env).ok_or(UpgradeError::NoPendingUpgrade)?;

    if pending.wasm_hash != *wasm_hash {
        return Err(UpgradeError::InvalidUpgradeWasmHash);
    }

    let executable_at = pending
        .proposed_at
        .checked_add(UPGRADE_TIMELOCK_SECONDS)
        .ok_or(UpgradeError::ArithmeticOverflow)?;
    if env.ledger().timestamp() < executable_at {
        return Err(UpgradeError::UpgradeTimelockNotElapsed);
    }

    env.storage()
        .instance()
        .remove(&UpgradeableDataKey::PendingUpgrade);
    UpgradeExecuted {
        wasm_hash: wasm_hash.clone(),
    }
    .publish(env);
    env.deployer()
        .update_current_contract_wasm(wasm_hash.clone());

    Ok(())
}

pub fn pending_upgrade(env: &Env) -> Option<PendingUpgrade> {
    env.storage()
        .instance()
        .get(&UpgradeableDataKey::PendingUpgrade)
}

pub fn upgrade_timelock() -> u64 {
    UPGRADE_TIMELOCK_SECONDS
}

fn is_zero_hash(env: &Env, wasm_hash: &BytesN<32>) -> bool {
    *wasm_hash == BytesN::from_array(env, &[0; 32])
}
