use protocol_shared::upgradeable::{self, PendingUpgrade};
use soroban_sdk::{contractimpl, Address, BytesN, Env};

use crate::{
    auth, error::Error, ttl, CollateralRegistry, CollateralRegistryArgs, CollateralRegistryClient,
};

#[contractimpl]
impl CollateralRegistry {
    pub fn extend_ttl(env: Env) {
        ttl::extend_instance_ttl(&env);
    }

    pub fn propose_upgrade(
        env: Env,
        admin: Address,
        new_wasm_hash: BytesN<32>,
    ) -> Result<(), Error> {
        auth::require_lucent_admin(&env, &admin)?;
        upgradeable::propose_upgrade(&env, &new_wasm_hash)?;
        ttl::extend_instance_ttl(&env);
        Ok(())
    }

    pub fn cancel_upgrade(env: Env, admin: Address) -> Result<(), Error> {
        auth::require_lucent_admin(&env, &admin)?;
        upgradeable::cancel_upgrade(&env);
        ttl::extend_instance_ttl(&env);
        Ok(())
    }

    pub fn execute_upgrade(
        env: Env,
        admin: Address,
        new_wasm_hash: BytesN<32>,
    ) -> Result<(), Error> {
        auth::require_lucent_admin(&env, &admin)?;
        ttl::extend_instance_ttl(&env);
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
