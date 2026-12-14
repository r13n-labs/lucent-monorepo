use soroban_sdk::Env;

use crate::constants::INSTANCE_TTL_THRESHOLD;

pub(crate) fn extend_instance_ttl(env: &Env) {
    let max_ttl = env.storage().max_ttl();
    env.storage()
        .instance()
        .extend_ttl(INSTANCE_TTL_THRESHOLD, max_ttl);
}
