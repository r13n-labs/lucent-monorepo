use soroban_sdk::{Address, Env};

use crate::{
    constants::{CLAIM_TTL_THRESHOLD, INSTANCE_TTL_THRESHOLD},
    storage::{self, DataKey},
    Error,
};

pub(crate) fn extend_instance_ttl(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(INSTANCE_TTL_THRESHOLD, env.storage().max_ttl());
}

pub(crate) fn extend_claim_ttl(env: &Env, account: &Address) -> Result<(), Error> {
    if !storage::has_claim(env, account) {
        return Err(Error::ClaimEntryNotFound);
    }
    env.storage().persistent().extend_ttl(
        &DataKey::Claimable(account.clone()),
        CLAIM_TTL_THRESHOLD,
        env.storage().max_ttl(),
    );
    Ok(())
}
