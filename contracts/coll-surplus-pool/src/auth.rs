use soroban_sdk::{Address, Env, Executable};

use crate::{storage, Error};

pub(crate) fn is_valid_wasm_role(env: &Env, role: &Address) -> bool {
    *role != env.current_contract_address()
        && matches!(role.executable(), Some(Executable::Wasm(_)))
}

pub(crate) fn is_valid_admin(admin: &Address) -> bool {
    matches!(
        admin.executable(),
        Some(Executable::Account) | Some(Executable::Wasm(_))
    )
}

pub(crate) fn require_admin(env: &Env, admin: &Address) -> Result<(), Error> {
    if storage::read_admin(env)? != *admin {
        return Err(Error::NotAdmin);
    }
    admin.require_auth();
    Ok(())
}

pub(crate) fn require_surplus_operator(env: &Env, operator: &Address) -> Result<(), Error> {
    if storage::read_trove_manager(env)? != *operator
        && storage::read_branch_manager(env)? != *operator
    {
        return Err(Error::NotSurplusOperator);
    }
    operator.require_auth();
    Ok(())
}

pub(crate) fn require_claim_authority(
    env: &Env,
    borrower_operations: &Address,
    account: &Address,
) -> Result<(), Error> {
    if storage::read_borrower_operations(env)? != *borrower_operations {
        return Err(Error::NotBorrowerOperations);
    }
    borrower_operations.require_auth();
    account.require_auth();
    Ok(())
}
