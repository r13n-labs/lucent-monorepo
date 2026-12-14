use soroban_sdk::{Address, Env, Executable};

use crate::{error::Error, storage};

pub(crate) fn valid_admin(address: &Address) -> bool {
    matches!(
        address.executable(),
        Some(Executable::Account) | Some(Executable::Wasm(_))
    )
}

pub(crate) fn require_admin(env: &Env, address: &Address) -> Result<(), Error> {
    if storage::admin(env)? != *address {
        return Err(Error::NotAdmin);
    }
    address.require_auth();
    Ok(())
}

fn require_role(address: &Address, expected: Address) -> Result<(), Error> {
    if *address != expected {
        return Err(Error::UnauthorizedOperator);
    }
    address.require_auth();
    Ok(())
}

pub(crate) fn require_borrower_operations(env: &Env, operator: &Address) -> Result<(), Error> {
    require_role(operator, storage::roles(env)?.borrower_operations)
}

pub(crate) fn require_branch_manager(env: &Env, operator: &Address) -> Result<(), Error> {
    require_role(operator, storage::roles(env)?.branch_manager)
}
