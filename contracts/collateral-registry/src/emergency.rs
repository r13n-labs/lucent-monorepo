use protocol_shared::branch::BranchManagerClient;
use soroban_sdk::{contractimpl, Address, Env};

use crate::{
    auth,
    constants::MAX_BRANCHES_PER_BATCH,
    error::Error,
    events::{
        AllBranchesPauseBatch, AllBranchesUnpauseBatch, BranchMintingPaused, BranchMintingUnpaused,
    },
    storage, ttl, AllBranchesBatchResult, CollateralRegistry, CollateralRegistryArgs,
    CollateralRegistryClient,
};

fn pause_branch(env: &Env, token: &Address) -> Result<(), Error> {
    let branch = storage::read_branch(env, token)?;
    if !storage::branch_active(env, token) {
        return Err(Error::InvalidRegistryState);
    }
    BranchManagerClient::new(env, &branch.branch_manager)
        .pause_minting_debt(&env.current_contract_address());
    BranchMintingPaused {
        token: token.clone(),
        branch_manager: branch.branch_manager,
    }
    .publish(env);
    Ok(())
}

fn unpause_branch(env: &Env, token: &Address) -> Result<(), Error> {
    let branch = storage::read_branch(env, token)?;
    if !storage::branch_active(env, token) {
        return Err(Error::InvalidRegistryState);
    }
    BranchManagerClient::new(env, &branch.branch_manager)
        .unpause_minting_debt(&env.current_contract_address());
    BranchMintingUnpaused {
        token: token.clone(),
        branch_manager: branch.branch_manager,
    }
    .publish(env);
    Ok(())
}

fn batch_bounds(
    branch_count: u32,
    start_index: u32,
    max_branches: u32,
) -> Result<(u32, u32), Error> {
    if branch_count == 0 {
        return Err(Error::NoBranchesRegistered);
    }
    if max_branches == 0 || max_branches > MAX_BRANCHES_PER_BATCH {
        return Err(Error::InvalidBranchBatch);
    }
    if start_index > branch_count {
        return Err(Error::InvalidBranchBatch);
    }
    let branches_processed = (branch_count - start_index).min(max_branches);
    Ok((branches_processed, start_index + branches_processed))
}

#[contractimpl]
impl CollateralRegistry {
    pub fn pause_branch_minting(env: Env, authority: Address, token: Address) -> Result<(), Error> {
        auth::require_pause_authority(&env, &authority)?;
        pause_branch(&env, &token)?;
        ttl::extend_instance_ttl(&env);
        Ok(())
    }

    pub fn unpause_branch_minting(
        env: Env,
        authority: Address,
        token: Address,
    ) -> Result<(), Error> {
        auth::require_lucent_admin(&env, &authority)?;
        unpause_branch(&env, &token)?;
        ttl::extend_instance_ttl(&env);
        Ok(())
    }

    /// Pauses a bounded slice of registered branches. Callers repeat with the
    /// returned `next_index` until `end_reached` is true. Reaching the end does
    /// not prove earlier slices were called, so operators must start at zero
    /// and verify every branch afterward.
    pub fn pause_all_branches_batch(
        env: Env,
        authority: Address,
        start_index: u32,
        max_branches: u32,
    ) -> Result<AllBranchesBatchResult, Error> {
        auth::require_pause_authority(&env, &authority)?;
        let tokens = storage::read_tokens(&env);
        let branch_count = tokens.len();
        let (branches_processed, next_index) =
            batch_bounds(branch_count, start_index, max_branches)?;
        for index in start_index..next_index {
            let token = tokens.get(index).ok_or(Error::InvalidRegistryState)?;
            pause_branch(&env, &token)?;
        }
        let result = AllBranchesBatchResult {
            branches_processed,
            next_index,
            end_reached: next_index == branch_count,
        };
        AllBranchesPauseBatch {
            start_index,
            branches_processed,
            next_index,
            end_reached: result.end_reached,
        }
        .publish(&env);
        ttl::extend_instance_ttl(&env);
        Ok(result)
    }

    /// Unpauses a bounded slice of registered branches. This is the
    /// Soroban-resource-bounded equivalent of Ebisu's `unpauseAllBranches` and
    /// is restricted to the current Lucent admin.
    pub fn unpause_all_branches_batch(
        env: Env,
        authority: Address,
        start_index: u32,
        max_branches: u32,
    ) -> Result<AllBranchesBatchResult, Error> {
        auth::require_lucent_admin(&env, &authority)?;
        let tokens = storage::read_tokens(&env);
        let branch_count = tokens.len();
        let (branches_processed, next_index) =
            batch_bounds(branch_count, start_index, max_branches)?;
        for index in start_index..next_index {
            let token = tokens.get(index).ok_or(Error::InvalidRegistryState)?;
            unpause_branch(&env, &token)?;
        }
        let result = AllBranchesBatchResult {
            branches_processed,
            next_index,
            end_reached: next_index == branch_count,
        };
        AllBranchesUnpauseBatch {
            start_index,
            branches_processed,
            next_index,
            end_reached: result.end_reached,
        }
        .publish(&env);
        ttl::extend_instance_ttl(&env);
        Ok(result)
    }
}
