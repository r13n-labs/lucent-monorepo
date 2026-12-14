use protocol_shared::{nft::TroveNftClient, troves::TroveManagerClient};
use soroban_sdk::{Address, Env, Executable, Vec};

use crate::{constants::MAX_COLLATERALS, error::Error, storage, types::Branch};

pub(crate) fn validate_initial_collaterals(
    star_usd: &Address,
    initial_collaterals: &Vec<Address>,
) -> Result<(), Error> {
    if initial_collaterals.len() > MAX_COLLATERALS {
        return Err(Error::MaxCollateralsReached);
    }
    for index in 0..initial_collaterals.len() {
        let token = initial_collaterals
            .get(index)
            .ok_or(Error::InvalidRegistryState)?;
        if !matches!(token.executable(), Some(Executable::StellarAsset)) || token == *star_usd {
            return Err(Error::InvalidCollateralToken);
        }
        for later in (index + 1)..initial_collaterals.len() {
            if initial_collaterals.get(later) == Some(token.clone()) {
                return Err(Error::DuplicateInitialCollateral);
            }
        }
    }
    Ok(())
}

pub(crate) fn ensure_branch_capacity(env: &Env) -> Result<(), Error> {
    let occupied = storage::read_tokens(env)
        .len()
        .checked_add(storage::pending_branch_count(env))
        .ok_or(Error::ArithmeticOverflow)?;
    if occupied >= MAX_COLLATERALS {
        Err(Error::MaxCollateralsReached)
    } else {
        Ok(())
    }
}

pub(crate) fn validate_branch(
    env: &Env,
    branch: &Branch,
    branch_factory: &Address,
) -> Result<(), Error> {
    if !matches!(branch.token.executable(), Some(Executable::StellarAsset))
        || branch.token == storage::read_star_usd(env)?
    {
        return Err(Error::InvalidCollateralToken);
    }

    let components = [
        &branch.trove_manager,
        &branch.trove_nft,
        &branch.stability_pool,
        &branch.borrower_operations,
        &branch.active_pool,
        &branch.branch_manager,
    ];
    let registry = env.current_contract_address();

    for (index, component) in components.iter().enumerate() {
        if !matches!(component.executable(), Some(Executable::Wasm(_))) {
            return Err(Error::InvalidBranchComponent);
        }
        if **component == *branch_factory || **component == registry {
            return Err(Error::InvalidBranchConfiguration);
        }
        if storage::component_registered(env, component) {
            return Err(Error::ComponentAlreadyRegistered);
        }
        if components
            .iter()
            .skip(index + 1)
            .any(|other| *component == *other)
        {
            return Err(Error::InvalidBranchConfiguration);
        }
    }

    if !matches!(
        TroveNftClient::new(env, &branch.trove_nft)
            .try_matches_components(&branch.trove_manager, &branch.borrower_operations),
        Ok(Ok(true))
    ) || !matches!(
        TroveManagerClient::new(env, &branch.trove_manager)
            .try_matches_ownership_components(&branch.borrower_operations, &branch.trove_nft),
        Ok(Ok(true))
    ) {
        return Err(Error::InvalidBranchConfiguration);
    }

    Ok(())
}
