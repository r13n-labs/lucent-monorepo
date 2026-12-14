use protocol_shared::{
    branch::BranchManagerClient,
    troves::{CoreComponents, InterestBatchManager, InterestDelegate, RiskParameters},
};
use soroban_sdk::{contractimpl, Address, Env};

use crate::{
    error::Error,
    storage::{self, CONTRACT_VERSION},
    types::Roles,
    BorrowerOperations, BorrowerOperationsArgs, BorrowerOperationsClient,
};

#[contractimpl]
impl BorrowerOperations {
    pub fn version() -> u32 {
        CONTRACT_VERSION
    }

    pub fn storage_version(env: Env) -> Result<u32, Error> {
        storage::storage_version(&env)
    }

    pub fn admin(env: Env) -> Result<Address, Error> {
        storage::admin(&env)
    }

    pub fn collateral_sac(env: Env) -> Result<Address, Error> {
        storage::collateral(&env)
    }

    pub fn star_usd_sac(env: Env) -> Result<Address, Error> {
        storage::star_usd(&env)
    }

    pub fn components_bound(env: Env) -> bool {
        storage::roles_bound(&env)
    }

    pub fn matches_components(
        env: Env,
        components: CoreComponents,
        branch_manager: Address,
    ) -> Result<bool, Error> {
        let value = storage::roles(&env)?;
        Ok(value.trove_manager == components.trove_manager
            && value.trove_nft == components.trove_nft
            && value.active_pool == components.active_pool
            && value.default_pool == components.default_pool
            && value.collateral_surplus_pool == components.collateral_surplus_pool
            && value.price_feed == components.price_feed
            && value.branch_manager == branch_manager
            && value.star_usd_controller == components.star_usd_controller
            && env.current_contract_address() == components.borrower_operations)
    }

    pub fn roles(env: Env) -> Result<Roles, Error> {
        storage::roles(&env)
    }

    pub fn risk_parameters(env: Env) -> Result<RiskParameters, Error> {
        Ok(BranchManagerClient::new(&env, &storage::roles(&env)?.branch_manager).risk_parameters())
    }

    pub fn interest_delegate(env: Env, trove_id: u32) -> Option<InterestDelegate> {
        storage::delegate(&env, trove_id)
    }

    pub fn interest_batch_manager(env: Env, manager: Address) -> Option<InterestBatchManager> {
        storage::batch_manager(&env, &manager)
    }
}
