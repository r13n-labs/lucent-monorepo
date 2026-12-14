use soroban_sdk::{contractimpl, Env};

use crate::{constants::INSTANCE_TTL_THRESHOLD, DefaultPool, DefaultPoolArgs, DefaultPoolClient};

pub(crate) fn extend_instance_ttl(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(INSTANCE_TTL_THRESHOLD, env.storage().max_ttl());
}

#[contractimpl]
impl DefaultPool {
    pub fn extend_ttl(env: Env) {
        extend_instance_ttl(&env);
    }
}
