//! A single, immutable source of protocol administration.
//!
//! Only governance entrypoints resolve the admin. Economic cross-contract
//! calls authenticate their existing component roles, avoiding registry
//! callbacks while the registry is already executing (Soroban forbids re-entry).

use soroban_sdk::{
    contractclient, contracterror, contracttype, panic_with_error, Address, Env, Executable,
};

use crate::registry::CollateralRegistryClient;

#[contractclient(name = "GovernedContractClient")]
pub trait GovernedContractInterface {
    fn admin_registry(env: Env) -> Address;
}

/// Check immutable bindings without resolving an admin or calling the registry.
pub fn matches_registry(env: &Env, component: &Address, registry: &Address) -> bool {
    matches!(GovernedContractClient::new(env, component).try_admin_registry(), Ok(Ok(value)) if value == *registry)
}

#[contracttype]
#[derive(Clone)]
enum GovernanceKey {
    AdminRegistry,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum GovernanceError {
    InvalidAdminRegistry = 1000,
    AdminRegistryAlreadySet = 1001,
}

/// Called only by a component constructor. The current registry admin must
/// authorize deployment; there is no mutable registry setter or wallet fallback.
pub fn initialize(env: &Env, admin_registry: &Address) -> Address {
    if env.storage().instance().has(&GovernanceKey::AdminRegistry) {
        panic_with_error!(env, GovernanceError::AdminRegistryAlreadySet);
    }
    if *admin_registry == env.current_contract_address()
        || !matches!(admin_registry.executable(), Some(Executable::Wasm(_)))
    {
        panic_with_error!(env, GovernanceError::InvalidAdminRegistry);
    }
    let admin = resolve(env, admin_registry).unwrap_or_else(|error| panic_with_error!(env, error));
    if !matches!(
        admin.executable(),
        Some(Executable::Account) | Some(Executable::Wasm(_))
    ) {
        panic_with_error!(env, GovernanceError::InvalidAdminRegistry);
    }
    admin.require_auth();
    env.storage()
        .instance()
        .set(&GovernanceKey::AdminRegistry, admin_registry);
    admin
}

pub fn registry(env: &Env) -> Address {
    env.storage()
        .instance()
        .get(&GovernanceKey::AdminRegistry)
        .unwrap_or_else(|| panic_with_error!(env, GovernanceError::InvalidAdminRegistry))
}

pub fn admin(env: &Env) -> Result<Address, GovernanceError> {
    resolve(env, &registry(env))
}

fn resolve(env: &Env, registry: &Address) -> Result<Address, GovernanceError> {
    match CollateralRegistryClient::new(env, registry).try_lucent_admin() {
        Ok(Ok(admin)) => Ok(admin),
        _ => Err(GovernanceError::InvalidAdminRegistry),
    }
}
