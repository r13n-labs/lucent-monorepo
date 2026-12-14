use soroban_sdk::{Address, Env, Executable};

use crate::{error::Error, storage};

pub(crate) fn require_lucent_admin(env: &Env, admin: &Address) -> Result<(), Error> {
    if storage::read_lucent_admin(env)? != *admin {
        return Err(Error::NotLucentAdmin);
    }
    admin.require_auth();
    Ok(())
}

pub(crate) fn require_pause_authority(env: &Env, authority: &Address) -> Result<(), Error> {
    if storage::read_pause_guardian(env)? != *authority
        && storage::read_lucent_admin(env)? != *authority
    {
        return Err(Error::NotPauseGuardian);
    }
    authority.require_auth();
    Ok(())
}

pub(crate) fn require_branch_factory(env: &Env, branch_factory: &Address) -> Result<(), Error> {
    let stored_factory = storage::read_branch_factory(env)?;
    if stored_factory != *branch_factory {
        return Err(Error::NotBranchFactory);
    }
    if !is_valid_wasm_contract(env, &stored_factory) {
        return Err(Error::InvalidBranchFactory);
    }
    branch_factory.require_auth();
    Ok(())
}

pub(crate) fn is_valid_admin(admin: &Address) -> bool {
    matches!(
        admin.executable(),
        Some(Executable::Account) | Some(Executable::Wasm(_))
    )
}

pub(crate) fn is_valid_wasm_contract(env: &Env, address: &Address) -> bool {
    *address != env.current_contract_address()
        && matches!(address.executable(), Some(Executable::Wasm(_)))
}
