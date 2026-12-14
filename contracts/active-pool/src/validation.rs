use soroban_sdk::{Address, Env, Executable};

use crate::{error::Error, types::PoolRoles};

pub(crate) fn is_valid_admin(admin: &Address) -> bool {
    matches!(
        admin.executable(),
        Some(Executable::Account) | Some(Executable::Wasm(_))
    )
}

pub(crate) fn validate_roles(
    env: &Env,
    admin: &Address,
    collateral_sac: &Address,
    roles: &PoolRoles,
) -> Result<(), Error> {
    let current_contract = env.current_contract_address();
    let protocol_roles = [
        &roles.borrower_operations,
        &roles.trove_manager,
        &roles.stability_pool,
        &roles.default_pool,
        &roles.branch_manager,
        &roles.star_usd_controller,
    ];

    for (index, role) in protocol_roles.iter().enumerate() {
        if !matches!(role.executable(), Some(Executable::Wasm(_)))
            || **role == current_contract
            || **role == *admin
            || **role == *collateral_sac
        {
            return Err(Error::InvalidRole);
        }
        if protocol_roles
            .iter()
            .skip(index + 1)
            .any(|other| *role == *other)
        {
            return Err(Error::InvalidRoleConfiguration);
        }
    }

    // The interest destination receives tokens but has no authority over the
    // pool. A testnet treasury may therefore be a ledger account, while a
    // later distribution router may remain a Wasm contract.
    let interest_recipient = &roles.interest_router;
    if !matches!(
        interest_recipient.executable(),
        Some(Executable::Account) | Some(Executable::Wasm(_))
    ) || *interest_recipient == current_contract
        || *interest_recipient == *admin
        || *interest_recipient == *collateral_sac
    {
        return Err(Error::InvalidRole);
    }
    if protocol_roles
        .iter()
        .any(|role| **role == *interest_recipient)
    {
        return Err(Error::InvalidRoleConfiguration);
    }

    Ok(())
}
