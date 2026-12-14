use soroban_sdk::{contractimpl, Address, Env};

use protocol_shared::troves::RATE_SCALE;

use crate::{
    auth, error::Error, events::PoolRolesBound, storage, ttl, types::PoolRoles, validation,
    ActivePool, ActivePoolArgs, ActivePoolClient,
};

#[contractimpl]
impl ActivePool {
    /// Binds the branch contracts exactly once after they all exist on-chain.
    /// No economic entrypoint is usable before this succeeds.
    pub fn bind_roles(
        env: Env,
        admin: Address,
        roles: PoolRoles,
        stability_pool_yield_split: i128,
    ) -> Result<(), Error> {
        auth::require_admin(&env, &admin)?;
        if storage::has_roles(&env) {
            return Err(Error::RolesAlreadyBound);
        }
        if !(0..=RATE_SCALE).contains(&stability_pool_yield_split) {
            return Err(Error::InvalidRiskParameters);
        }
        validation::validate_roles(&env, &admin, &storage::read_collateral_sac(&env)?, &roles)?;

        storage::set_roles(&env, &roles);
        storage::set_stability_pool_yield_split(&env, stability_pool_yield_split);
        PoolRolesBound {
            roles,
            stability_pool_yield_split,
        }
        .publish(&env);
        ttl::extend_instance_ttl(&env);
        Ok(())
    }

    /// Atomically mirrors the BranchManager's timelocked yield split without
    /// making ActivePool call back into a BranchManager already on the stack.
    pub fn set_stability_pool_yield_split(
        env: Env,
        operator: Address,
        value: i128,
    ) -> Result<(), Error> {
        auth::require_branch_manager(&env, &operator)?;
        if !(0..=RATE_SCALE).contains(&value) {
            return Err(Error::InvalidRiskParameters);
        }
        storage::set_stability_pool_yield_split(&env, value);
        ttl::extend_instance_ttl(&env);
        Ok(())
    }
}
