use protocol_shared::{nft::TroveNftClient, ordering::SortedTrovesClient, troves::TroveStatus};
use soroban_sdk::{contractimpl, Address, Env};

use crate::{
    constants::{INSTANCE_TTL_THRESHOLD, PERSISTENT_TTL_THRESHOLD},
    error::Error,
    storage, TroveManager, TroveManagerArgs, TroveManagerClient,
};

pub(crate) fn extend_instance(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(INSTANCE_TTL_THRESHOLD, env.storage().max_ttl());
}

pub(crate) fn extend_persistent<K>(env: &Env, key: &K)
where
    K: soroban_sdk::IntoVal<Env, soroban_sdk::Val>,
{
    env.storage().persistent().extend_ttl(
        key,
        PERSISTENT_TTL_THRESHOLD.min(env.storage().max_ttl()),
        env.storage().max_ttl(),
    );
}

#[contractimpl]
impl TroveManager {
    pub fn extend_ttl(env: Env) {
        extend_instance(&env);
    }

    pub fn extend_trove_ttl(env: Env, trove_id: u32) -> Result<(), Error> {
        let trove = storage::trove(&env, trove_id)?;
        let roles = storage::roles(&env)?;
        TroveNftClient::new(&env, &roles.trove_nft).extend_token_ttl(&trove_id);
        if trove.status == TroveStatus::Active {
            let sorted = SortedTrovesClient::new(&env, &roles.sorted_troves);
            sorted.extend_ttl();
            sorted.extend_node_ttl(&trove_id);
        }
        extend_instance(&env);
        Ok(())
    }

    pub fn extend_batch_ttl(env: Env, manager: Address) -> Result<(), Error> {
        storage::batch(&env, &manager)?;
        storage::batch_members(&env, &manager);
        Ok(())
    }
}
