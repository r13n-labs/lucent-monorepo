use soroban_sdk::{Address, Env, Executable};

use crate::{error::Error, storage};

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
