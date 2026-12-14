use soroban_sdk::{Address, Env};

use crate::{error::Error, storage};

pub(crate) fn require_admin(env: &Env, admin: &Address) -> Result<(), Error> {
    if storage::read_admin(env)? != *admin {
        return Err(Error::NotAdmin);
    }
    admin.require_auth();
    Ok(())
}

fn require_operator(operator: &Address, authorized: bool) -> Result<(), Error> {
    if !authorized {
        return Err(Error::UnauthorizedOperator);
    }
    operator.require_auth();
    Ok(())
}

pub(crate) fn require_depositor(env: &Env, operator: &Address) -> Result<(), Error> {
    let roles = storage::read_roles(env)?;
    require_operator(
        operator,
        *operator == roles.borrower_operations || *operator == roles.default_pool,
    )
}

pub(crate) fn require_withdrawer(env: &Env, operator: &Address) -> Result<(), Error> {
    let roles = storage::read_roles(env)?;
    require_operator(
        operator,
        *operator == roles.borrower_operations
            || *operator == roles.trove_manager
            || *operator == roles.stability_pool
            || *operator == roles.branch_manager,
    )
}

pub(crate) fn require_default_pool(env: &Env, operator: &Address) -> Result<(), Error> {
    let roles = storage::read_roles(env)?;
    require_operator(operator, *operator == roles.default_pool)
}

pub(crate) fn require_default_pool_sender(env: &Env, operator: &Address) -> Result<(), Error> {
    let roles = storage::read_roles(env)?;
    require_operator(
        operator,
        *operator == roles.trove_manager || *operator == roles.branch_manager,
    )
}

pub(crate) fn require_debt_operator(env: &Env, operator: &Address) -> Result<(), Error> {
    let roles = storage::read_roles(env)?;
    require_operator(
        operator,
        *operator == roles.borrower_operations
            || *operator == roles.trove_manager
            || *operator == roles.branch_manager,
    )
}

pub(crate) fn require_interest_operator(env: &Env, operator: &Address) -> Result<(), Error> {
    let roles = storage::read_roles(env)?;
    require_operator(
        operator,
        *operator == roles.borrower_operations || *operator == roles.branch_manager,
    )
}

pub(crate) fn require_stability_pool(env: &Env, operator: &Address) -> Result<(), Error> {
    let roles = storage::read_roles(env)?;
    require_operator(operator, *operator == roles.stability_pool)
}

pub(crate) fn require_branch_manager(env: &Env, operator: &Address) -> Result<(), Error> {
    let roles = storage::read_roles(env)?;
    require_operator(operator, *operator == roles.branch_manager)
}
