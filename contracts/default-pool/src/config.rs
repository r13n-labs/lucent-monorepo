use protocol_shared::pools::ActivePoolClient;
use soroban_sdk::{contractimpl, Address, Env};

use crate::{
    auth, events::DefaultPoolRolesBound, storage, ttl, DefaultPool, DefaultPoolArgs,
    DefaultPoolClient, Error,
};

#[contractimpl]
impl DefaultPool {
    pub fn bind_roles(
        env: Env,
        admin: Address,
        active_pool: Address,
        trove_manager: Address,
    ) -> Result<(), Error> {
        auth::require_admin(&env, &admin)?;
        if storage::roles_bound(&env) {
            return Err(Error::RolesAlreadyBound);
        }
        if !auth::valid_wasm(&env, &active_pool) {
            return Err(Error::InvalidActivePool);
        }
        if !auth::valid_wasm(&env, &trove_manager) {
            return Err(Error::InvalidTroveManager);
        }
        if active_pool == trove_manager {
            return Err(Error::InvalidRoleConfiguration);
        }

        let client = ActivePoolClient::new(&env, &active_pool);
        let collateral = match client.try_collateral_sac() {
            Ok(Ok(value)) => value,
            _ => return Err(Error::InvalidActivePool),
        };
        let configured_default = match client.try_default_pool() {
            Ok(Ok(value)) => value,
            _ => return Err(Error::InvalidActivePool),
        };
        let configured_trove_manager = match client.try_trove_manager() {
            Ok(Ok(value)) => value,
            _ => return Err(Error::InvalidActivePool),
        };
        if collateral != storage::collateral_sac(&env)?
            || configured_default != env.current_contract_address()
            || configured_trove_manager != trove_manager
        {
            return Err(Error::ActivePoolRelationshipMismatch);
        }

        storage::bind_roles(&env, &active_pool, &trove_manager);
        DefaultPoolRolesBound {
            active_pool,
            trove_manager,
        }
        .publish(&env);
        ttl::extend_instance_ttl(&env);
        Ok(())
    }
}
