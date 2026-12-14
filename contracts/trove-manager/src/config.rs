use protocol_shared::{
    ordering::SortedTrovesClient,
    pools::{ActivePoolClient, DefaultPoolClient},
};
use soroban_sdk::{contractimpl, Address, Env, Executable};

use crate::{
    auth, error::Error, events::RolesBound, storage, ttl, types::Roles, TroveManager,
    TroveManagerArgs, TroveManagerClient,
};

fn valid_wasm(env: &Env, address: &Address) -> bool {
    matches!(address.executable(), Some(Executable::Wasm(_)))
        && *address != env.current_contract_address()
}

fn validate_roles(env: &Env, roles: &Roles) -> Result<(), Error> {
    let addresses = [
        &roles.borrower_operations,
        &roles.trove_nft,
        &roles.active_pool,
        &roles.default_pool,
        &roles.branch_manager,
        &roles.sorted_troves,
    ];
    for (index, address) in addresses.iter().enumerate() {
        if !valid_wasm(env, address) {
            return Err(Error::InvalidRole);
        }
        if addresses
            .iter()
            .skip(index + 1)
            .any(|other| *address == *other)
        {
            return Err(Error::InvalidRoleConfiguration);
        }
    }

    let collateral = storage::collateral(env)?;
    if !matches!(
        ActivePoolClient::new(env, &roles.active_pool).try_collateral_sac(),
        Ok(Ok(value)) if value == collateral
    ) || !matches!(
        DefaultPoolClient::new(env, &roles.default_pool).try_collateral_sac(),
        Ok(Ok(value)) if value == collateral
    ) || !matches!(
        SortedTrovesClient::new(env, &roles.sorted_troves).try_trove_manager(),
        Ok(Ok(value)) if value == env.current_contract_address()
    ) {
        return Err(Error::InvalidRoleConfiguration);
    }
    Ok(())
}

#[contractimpl]
impl TroveManager {
    pub fn bind_roles(env: Env, admin: Address, roles: Roles) -> Result<(), Error> {
        auth::require_admin(&env, &admin)?;
        if storage::roles_bound(&env) {
            return Err(Error::RolesAlreadyBound);
        }
        validate_roles(&env, &roles)?;
        storage::set_roles(&env, roles.clone());
        RolesBound { roles }.publish(&env);
        ttl::extend_instance(&env);
        Ok(())
    }
}
