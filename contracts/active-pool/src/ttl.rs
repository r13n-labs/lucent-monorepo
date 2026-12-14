use soroban_sdk::{contractimpl, Env};

use crate::{constants::INSTANCE_TTL_THRESHOLD, ActivePool, ActivePoolArgs, ActivePoolClient};

pub(crate) fn extend_instance_ttl(env: &Env) {
    let max_ttl = env.storage().max_ttl();
    env.storage()
        .instance()
        .extend_ttl(INSTANCE_TTL_THRESHOLD, max_ttl);
}

#[contractimpl]
impl ActivePool {
    /// Permissionless maintenance. This extends only this contract's instance
    /// entry; the XLM SAC maintains its own ledger entries.
    pub fn extend_ttl(env: Env) {
        extend_instance_ttl(&env);
    }
}
