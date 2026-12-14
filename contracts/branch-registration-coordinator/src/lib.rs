#![no_std]

//! Narrow governance coordinator for delayed collateral-branch registration.
//!
//! Component deployment and binding stay in reviewed deployment tooling. This
//! contract exists only because CollateralRegistry requires a Wasm invoker for
//! the mint-authority proposal and activation calls.

use protocol_shared::registry::{Branch, CollateralRegistryClient as RegistryClient};
use protocol_shared::upgradeable::{self, PendingUpgrade, UpgradeError};
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, Address,
    BytesN, Env, Executable,
};

const CONTRACT_VERSION: u32 = 1;
const STORAGE_VERSION: u32 = 1;
const INSTANCE_TTL_THRESHOLD: u32 = 120_960;

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Registry,
    StorageVersion,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    NotInitialized = 1,
    InvalidRegistry = 2,
    RegistryFactoryAlreadySet = 3,
    NotRegistryAdmin = 4,
    NoPendingUpgrade = 5,
    InvalidUpgradeWasmHash = 6,
    UpgradeTimelockNotElapsed = 7,
    UpgradeArithmeticOverflow = 8,
}

#[contractevent(topics = ["coordinator", "initialized"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Initialized {
    pub registry: Address,
    pub registry_admin: Address,
}

#[contractevent(topics = ["branch", "proposed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BranchProposed {
    #[topic]
    pub token: Address,
}

#[contractevent(topics = ["branch", "executed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BranchExecuted {
    #[topic]
    pub token: Address,
}

#[contract]
pub struct BranchRegistrationCoordinator;

fn registry(env: &Env) -> Result<Address, Error> {
    env.storage()
        .instance()
        .get(&DataKey::Registry)
        .ok_or(Error::NotInitialized)
}

fn extend_ttl(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(INSTANCE_TTL_THRESHOLD, env.storage().max_ttl());
}

fn registry_admin(env: &Env) -> Result<Address, Error> {
    let registry = registry(env)?;
    match RegistryClient::new(env, &registry).try_lucent_admin() {
        Ok(Ok(admin)) => Ok(admin),
        _ => Err(Error::InvalidRegistry),
    }
}

fn require_registry_admin(env: &Env, address: &Address) -> Result<(), Error> {
    if registry_admin(env)? != *address {
        return Err(Error::NotRegistryAdmin);
    }
    address.require_auth();
    Ok(())
}

#[contractimpl]
impl BranchRegistrationCoordinator {
    pub fn __constructor(env: Env, registry_address: Address) {
        if !matches!(registry_address.executable(), Some(Executable::Wasm(_))) {
            panic_with_error!(&env, Error::InvalidRegistry);
        }
        let client = RegistryClient::new(&env, &registry_address);
        let admin = match client.try_lucent_admin() {
            Ok(Ok(admin)) => admin,
            _ => panic_with_error!(&env, Error::InvalidRegistry),
        };
        if matches!(client.try_branch_factory(), Ok(Ok(_))) {
            panic_with_error!(&env, Error::RegistryFactoryAlreadySet);
        }
        admin.require_auth();
        env.storage()
            .instance()
            .set(&DataKey::Registry, &registry_address);
        env.storage()
            .instance()
            .set(&DataKey::StorageVersion, &STORAGE_VERSION);
        Initialized {
            registry: registry_address,
            registry_admin: admin,
        }
        .publish(&env);
        extend_ttl(&env);
    }

    pub fn propose_branch(env: Env, admin: Address, branch: Branch) -> Result<(), Error> {
        require_registry_admin(&env, &admin)?;
        let registry = registry(&env)?;
        RegistryClient::new(&env, &registry)
            .propose_new_branch(&env.current_contract_address(), &branch);
        BranchProposed {
            token: branch.token,
        }
        .publish(&env);
        extend_ttl(&env);
        Ok(())
    }

    pub fn execute_branch(env: Env, admin: Address, token: Address) -> Result<(), Error> {
        require_registry_admin(&env, &admin)?;
        let registry = registry(&env)?;
        RegistryClient::new(&env, &registry)
            .execute_new_branch(&env.current_contract_address(), &token);
        BranchExecuted { token }.publish(&env);
        extend_ttl(&env);
        Ok(())
    }

    pub fn registry(env: Env) -> Result<Address, Error> {
        registry(&env)
    }

    pub fn registry_admin(env: Env) -> Result<Address, Error> {
        registry_admin(&env)
    }

    pub fn version() -> u32 {
        CONTRACT_VERSION
    }

    pub fn storage_version(env: Env) -> Result<u32, Error> {
        env.storage()
            .instance()
            .get(&DataKey::StorageVersion)
            .ok_or(Error::NotInitialized)
    }

    pub fn extend_ttl(env: Env) {
        extend_ttl(&env);
    }

    pub fn propose_upgrade(
        env: Env,
        admin: Address,
        new_wasm_hash: BytesN<32>,
    ) -> Result<(), Error> {
        require_registry_admin(&env, &admin)?;
        upgradeable::propose_upgrade(&env, &new_wasm_hash)?;
        Ok(())
    }

    pub fn cancel_upgrade(env: Env, admin: Address) -> Result<(), Error> {
        require_registry_admin(&env, &admin)?;
        upgradeable::cancel_upgrade(&env);
        Ok(())
    }

    pub fn execute_upgrade(
        env: Env,
        admin: Address,
        new_wasm_hash: BytesN<32>,
    ) -> Result<(), Error> {
        require_registry_admin(&env, &admin)?;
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

#[cfg(test)]
mod test;
