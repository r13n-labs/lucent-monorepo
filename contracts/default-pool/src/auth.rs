use soroban_sdk::{Address, Env, Executable};

use crate::{storage, Error};

pub(crate) fn valid_admin(admin: &Address) -> bool {
    matches!(
        admin.executable(),
        Some(Executable::Account) | Some(Executable::Wasm(_))
    )
}

pub(crate) fn valid_wasm(env: &Env, address: &Address) -> bool {
    *address != env.current_contract_address()
        && matches!(address.executable(), Some(Executable::Wasm(_)))
}

pub(crate) fn require_admin(env: &Env, admin: &Address) -> Result<(), Error> {
    if storage::admin(env)? != *admin {
        return Err(Error::NotAdmin);
    }
    admin.require_auth();
    Ok(())
}

pub(crate) fn require_active_pool(env: &Env, operator: &Address) -> Result<(), Error> {
    if storage::active_pool(env)? != *operator {
        return Err(Error::NotActivePool);
    }
    operator.require_auth();
    Ok(())
}

pub(crate) fn require_trove_manager(env: &Env, operator: &Address) -> Result<(), Error> {
    if storage::trove_manager(env)? != *operator {
        return Err(Error::NotTroveManager);
    }
    operator.require_auth();
    Ok(())
}
