use protocol_shared::stablecoin::{StarUsdBranchOperators, StarUsdControllerClient};
use soroban_sdk::{contractimpl, token::StellarAssetClient, Address, Env, Executable};

use crate::{
    auth,
    constants::{BRANCH_ACTIVATION_TIMELOCK_SECONDS, MAX_COLLATERALS},
    error::Error,
    events::{BranchActivated, BranchProposalCanceled, BranchProposed},
    storage, ttl,
    types::{Branch, PendingBranch},
    validation, CollateralRegistry, CollateralRegistryArgs, CollateralRegistryClient,
};

#[contractimpl]
impl CollateralRegistry {
    /// Proposes one exact branch record for delayed activation.
    pub fn propose_new_branch(
        env: Env,
        branch_factory: Address,
        branch: Branch,
    ) -> Result<(), Error> {
        auth::require_branch_factory(&env, &branch_factory)?;
        if storage::has_branch(&env, &branch.token) {
            return Err(Error::TokenAlreadyRegistered);
        }
        if storage::has_pending_branch(&env, &branch.token) {
            return Err(Error::BranchProposalAlreadyExists);
        }
        validation::ensure_branch_capacity(&env)?;
        validation::validate_branch(&env, &branch, &branch_factory)?;

        let proposed_at = env.ledger().timestamp();
        let executable_at = if storage::is_initial_collateral(&env, &branch.token) {
            proposed_at
        } else {
            proposed_at
                .checked_add(BRANCH_ACTIVATION_TIMELOCK_SECONDS)
                .ok_or(Error::ArithmeticOverflow)?
        };
        let pending = PendingBranch {
            branch: branch.clone(),
            proposed_at,
            executable_at,
        };
        storage::store_pending_branch(&env, &pending)?;

        BranchProposed {
            token: branch.token.clone(),
            branch,
            proposed_at,
            executable_at,
        }
        .publish(&env);
        ttl::extend_instance_ttl(&env);
        Ok(())
    }

    pub fn execute_new_branch(
        env: Env,
        branch_factory: Address,
        token: Address,
    ) -> Result<(), Error> {
        auth::require_branch_factory(&env, &branch_factory)?;
        let pending = storage::read_pending_branch(&env, &token)?;
        if env.ledger().timestamp() < pending.executable_at {
            return Err(Error::BranchActivationTimelockNotElapsed);
        }
        let uses_initial_exemption = pending.executable_at == pending.proposed_at;
        if uses_initial_exemption && !storage::is_initial_collateral(&env, &token) {
            return Err(Error::InvalidRegistryState);
        }
        if storage::has_branch(&env, &token) {
            return Err(Error::TokenAlreadyRegistered);
        }
        if storage::read_tokens(&env).len() >= MAX_COLLATERALS {
            return Err(Error::MaxCollateralsReached);
        }
        validation::validate_branch(&env, &pending.branch, &branch_factory)?;

        let branch = pending.branch;
        let index = storage::register_branch(&env, &branch)?;
        if uses_initial_exemption && !storage::consume_initial_collateral(&env, &token) {
            return Err(Error::InvalidRegistryState);
        }
        let registry = env.current_contract_address();
        StarUsdControllerClient::new(&env, &star_usd_controller(&env)?)
            .register_branch_operators(&registry, &operators(&branch));
        BranchActivated {
            token,
            index,
            branch,
        }
        .publish(&env);
        ttl::extend_instance_ttl(&env);
        Ok(())
    }

    pub fn cancel_branch_proposal(env: Env, admin: Address, token: Address) -> Result<(), Error> {
        auth::require_lucent_admin(&env, &admin)?;
        storage::read_pending_branch(&env, &token)?;
        storage::remove_pending_branch(&env, &token)?;
        BranchProposalCanceled { token }.publish(&env);
        ttl::extend_instance_ttl(&env);
        Ok(())
    }
}

fn operators(branch: &Branch) -> StarUsdBranchOperators {
    StarUsdBranchOperators {
        borrower_operations: branch.borrower_operations.clone(),
        active_pool: branch.active_pool.clone(),
        trove_manager: branch.trove_manager.clone(),
        stability_pool: branch.stability_pool.clone(),
        branch_manager: branch.branch_manager.clone(),
    }
}

fn star_usd_controller(env: &Env) -> Result<Address, Error> {
    let star_usd = storage::read_star_usd(env)?;
    let controller = match StellarAssetClient::new(env, &star_usd).try_admin() {
        Ok(Ok(address)) => address,
        _ => return Err(Error::InvalidStarUSDController),
    };
    if !matches!(controller.executable(), Some(Executable::Wasm(_))) {
        return Err(Error::InvalidStarUSDController);
    }
    Ok(controller)
}
