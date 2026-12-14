use soroban_sdk::{contractimpl, Env};

use crate::{
    constants::INSTANCE_TTL_THRESHOLD, XlmUsdTestOracle, XlmUsdTestOracleArgs,
    XlmUsdTestOracleClient,
};

pub(crate) fn extend_instance_ttl(env: &Env) {
    let max_ttl = env.storage().max_ttl();
    env.storage()
        .instance()
        .extend_ttl(INSTANCE_TTL_THRESHOLD, max_ttl);
}

#[contractimpl]
impl XlmUsdTestOracle {
    pub fn extend_ttl(env: Env) {
        extend_instance_ttl(&env);
    }
}
