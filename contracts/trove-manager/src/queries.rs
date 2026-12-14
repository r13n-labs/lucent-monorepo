use protocol_shared::troves::{LatestBatch, LatestTrove, Trove};
use soroban_sdk::{contractimpl, Address, Env};

use crate::{
    batches, error::Error, storage, types::Roles, views, TroveManager, TroveManagerArgs,
    TroveManagerClient, CONTRACT_VERSION,
};

#[contractimpl]
impl TroveManager {
    pub fn version() -> u32 {
        CONTRACT_VERSION
    }

    pub fn storage_version(env: Env) -> Result<u32, Error> {
        storage::storage_version(&env)
    }

    pub fn admin(env: Env) -> Result<Address, Error> {
        storage::admin(&env)
    }

    pub fn roles(env: Env) -> Result<Roles, Error> {
        storage::roles(&env)
    }

    pub fn collateral_sac(env: Env) -> Result<Address, Error> {
        storage::collateral(&env)
    }

    pub fn matches_components(
        env: Env,
        borrower_operations: Address,
        active_pool: Address,
        default_pool: Address,
        trove_nft: Address,
    ) -> Result<bool, Error> {
        let roles = storage::roles(&env)?;
        Ok(roles.borrower_operations == borrower_operations
            && roles.active_pool == active_pool
            && roles.default_pool == default_pool
            && roles.trove_nft == trove_nft)
    }

    pub fn matches_ownership_components(
        env: Env,
        borrower_operations: Address,
        trove_nft: Address,
    ) -> Result<bool, Error> {
        let roles = storage::roles(&env)?;
        Ok(roles.borrower_operations == borrower_operations && roles.trove_nft == trove_nft)
    }

    pub fn active_count(env: Env) -> Result<u64, Error> {
        storage::active_count(&env)
    }

    pub fn last_zombie_trove(env: Env) -> Result<Option<u32>, Error> {
        storage::last_zombie_trove(&env)
    }

    pub fn total_stakes(env: Env) -> Result<i128, Error> {
        storage::total_stakes(&env)
    }

    pub fn trove(env: Env, trove_id: u32) -> Result<Trove, Error> {
        storage::trove_without_ttl_extension(&env, trove_id)
    }

    /// Like Ebisu's `getLatestTroveData`, reports the trove's effective rate:
    /// a batched trove's own rate is zero and its batch owns the rate. The
    /// stored record (`trove`) keeps the raw value.
    pub fn latest_trove(env: Env, trove_id: u32) -> Result<LatestTrove, Error> {
        let mut latest = views::latest_trove(&env, trove_id)?;
        latest.trove.annual_interest_rate = views::trove_rate(&env, &latest.trove)?;
        Ok(latest)
    }

    pub fn latest_batch(env: Env, manager: Address) -> Result<LatestBatch, Error> {
        views::latest_batch(&env, &manager)
    }

    pub fn batch_can_be_kicked(env: Env, manager: Address) -> Result<bool, Error> {
        batches::can_kick(&views::latest_batch(&env, &manager)?)
    }
}
