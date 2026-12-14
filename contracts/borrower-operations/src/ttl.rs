use protocol_shared::troves::TroveManagerClient;
use soroban_sdk::{contractimpl, Env};

use crate::{
    error::Error, storage, BorrowerOperations, BorrowerOperationsArgs, BorrowerOperationsClient,
};

const INSTANCE_TTL_THRESHOLD: u32 = 120_960;
const PERSISTENT_TTL_THRESHOLD: u32 = 2_592_000;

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
impl BorrowerOperations {
    pub fn extend_ttl(env: Env) {
        extend_instance(&env);
    }

    /// Permissionless keeper entrypoint for every persistent record tied to a
    /// trove across BorrowerOperations, TroveManager, TroveNFT, and the
    /// ordering contract. Batched troves also maintain the shared batch
    /// accounting, member list, and BorrowerOperations manager configuration.
    pub fn extend_trove_ttl(env: Env, trove_id: u32) -> Result<(), Error> {
        let roles = storage::roles(&env)?;
        let trove_manager = TroveManagerClient::new(&env, &roles.trove_manager);
        let trove = trove_manager.trove(&trove_id);
        trove_manager.extend_trove_ttl(&trove_id);
        if let Some(manager) = trove.batch_manager {
            trove_manager.extend_batch_ttl(&manager);
            storage::batch_manager(&env, &manager);
        }
        storage::delegate(&env, trove_id);
        extend_instance(&env);
        Ok(())
    }
}
