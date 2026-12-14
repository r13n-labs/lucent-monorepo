use soroban_sdk::{contractimpl, Address, Env};

use crate::{
    auth, error::Error, events::ShutdownSet, interest, storage, ttl, ActivePool, ActivePoolArgs,
    ActivePoolClient,
};

#[contractimpl]
impl ActivePool {
    /// Irreversibly freezes interest accrual at the current ledger timestamp.
    /// BranchManager is responsible for checking the shutdown collateral ratio.
    pub fn set_shutdown(env: Env, operator: Address) -> Result<u64, Error> {
        auth::require_branch_manager(&env, &operator)?;
        if storage::shutdown_at(&env)?.is_some() {
            return Err(Error::ShutdownAlreadySet);
        }
        let timestamp = env.ledger().timestamp();
        interest::settle_for_shutdown(&env)?;
        storage::set_shutdown_at(&env, Some(timestamp));
        ShutdownSet {
            shutdown_at: timestamp,
        }
        .publish(&env);
        ttl::extend_instance_ttl(&env);
        Ok(timestamp)
    }
}
