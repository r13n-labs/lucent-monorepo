use protocol_shared::{
    branch::BranchManagerClient,
    nft::TroveNftClient,
    pools::{ActivePoolClient, CollSurplusPoolClient, DefaultPoolClient},
    price_feed::PriceFeedClient,
    stablecoin::StarUsdControllerClient,
    troves::{CoreComponents, TroveManagerClient},
};
use soroban_sdk::{contractimpl, Address, Env, Executable};

use crate::{
    error::Error, events::ComponentsBound, storage, ttl, types::Roles, BorrowerOperations,
    BorrowerOperationsArgs, BorrowerOperationsClient,
};

fn require_admin(env: &Env, admin: &Address) -> Result<(), Error> {
    if storage::admin(env)? != *admin {
        return Err(Error::NotAdmin);
    }
    admin.require_auth();
    Ok(())
}

fn validate(env: &Env, roles: &Roles) -> Result<(), Error> {
    let addresses = [
        &roles.trove_manager,
        &roles.trove_nft,
        &roles.active_pool,
        &roles.default_pool,
        &roles.collateral_surplus_pool,
        &roles.price_feed,
        &roles.branch_manager,
        &roles.star_usd_controller,
    ];
    for (index, address) in addresses.iter().enumerate() {
        if !matches!(address.executable(), Some(Executable::Wasm(_)))
            || **address == env.current_contract_address()
        {
            return Err(Error::InvalidComponent);
        }
        if addresses
            .iter()
            .skip(index + 1)
            .any(|other| *address == *other)
        {
            return Err(Error::ComponentRelationshipMismatch);
        }
    }
    let collateral = storage::collateral(env)?;
    let star_usd = storage::star_usd(env)?;
    let current = env.current_contract_address();
    let core = CoreComponents {
        borrower_operations: current.clone(),
        trove_manager: roles.trove_manager.clone(),
        trove_nft: roles.trove_nft.clone(),
        active_pool: roles.active_pool.clone(),
        default_pool: roles.default_pool.clone(),
        collateral_surplus_pool: roles.collateral_surplus_pool.clone(),
        price_feed: roles.price_feed.clone(),
        star_usd_controller: roles.star_usd_controller.clone(),
    };
    if !matches!(
        TroveManagerClient::new(env, &roles.trove_manager).try_matches_components(
            &current,
            &roles.active_pool,
            &roles.default_pool,
            &roles.trove_nft,
        ),
        Ok(Ok(true))
    ) || !matches!(
        TroveNftClient::new(env, &roles.trove_nft)
            .try_matches_components(&roles.trove_manager, &current),
        Ok(Ok(true))
    ) || !matches!(
        ActivePoolClient::new(env, &roles.active_pool).try_collateral_sac(),
        Ok(Ok(address)) if address == collateral
    ) || !matches!(
        ActivePoolClient::new(env, &roles.active_pool).try_borrower_operations(),
        Ok(Ok(address)) if address == current
    ) || !matches!(
        ActivePoolClient::new(env, &roles.active_pool).try_trove_manager(),
        Ok(Ok(address)) if address == roles.trove_manager
    ) || !matches!(
        ActivePoolClient::new(env, &roles.active_pool).try_default_pool(),
        Ok(Ok(address)) if address == roles.default_pool
    ) || !matches!(
        ActivePoolClient::new(env, &roles.active_pool).try_branch_manager(),
        Ok(Ok(address)) if address == roles.branch_manager
    ) || !matches!(
        ActivePoolClient::new(env, &roles.active_pool).try_star_usd_controller(),
        Ok(Ok(address)) if address == roles.star_usd_controller
    ) || !matches!(
        DefaultPoolClient::new(env, &roles.default_pool).try_collateral_sac(),
        Ok(Ok(address)) if address == collateral
    ) || !matches!(
        DefaultPoolClient::new(env, &roles.default_pool).try_active_pool(),
        Ok(Ok(address)) if address == roles.active_pool
    ) || !matches!(
        DefaultPoolClient::new(env, &roles.default_pool).try_trove_manager(),
        Ok(Ok(address)) if address == roles.trove_manager
    ) || !matches!(
        CollSurplusPoolClient::new(env, &roles.collateral_surplus_pool).try_collateral(),
        Ok(Ok(address)) if address == collateral
    ) || !matches!(
        CollSurplusPoolClient::new(env, &roles.collateral_surplus_pool).try_trove_manager(),
        Ok(Ok(address)) if address == roles.trove_manager
    ) || !matches!(
        CollSurplusPoolClient::new(env, &roles.collateral_surplus_pool).try_borrower_operations(),
        Ok(Ok(address)) if address == current
    ) || !matches!(
        CollSurplusPoolClient::new(env, &roles.collateral_surplus_pool).try_branch_manager(),
        Ok(Ok(address)) if address == roles.branch_manager
    ) || !matches!(
        PriceFeedClient::new(env, &roles.price_feed).try_asset(),
        Ok(Ok(address)) if address == collateral
    ) || !matches!(
        StarUsdControllerClient::new(env, &roles.star_usd_controller).try_sac(),
        Ok(Ok(address)) if address == star_usd
    ) || !matches!(
        BranchManagerClient::new(env, &roles.branch_manager).try_matches_components(&core),
        Ok(Ok(true))
    ) || !matches!(
        BranchManagerClient::new(env, &roles.branch_manager).try_admin(),
        Ok(Ok(address)) if address == storage::admin(env)?
    ) {
        return Err(Error::ComponentRelationshipMismatch);
    }
    Ok(())
}

#[contractimpl]
impl BorrowerOperations {
    pub fn bind_components(env: Env, admin: Address, roles: Roles) -> Result<(), Error> {
        require_admin(&env, &admin)?;
        if storage::roles_bound(&env) {
            return Err(Error::ComponentsAlreadyBound);
        }
        validate(&env, &roles)?;
        storage::set_roles(&env, &roles);
        ComponentsBound { roles }.publish(&env);
        ttl::extend_instance(&env);
        Ok(())
    }
}
