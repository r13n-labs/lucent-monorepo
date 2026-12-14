use soroban_sdk::{contractimpl, Address, Env};

use crate::{
    auth, events::RolesBound, storage, ttl, CollSurplusPool, CollSurplusPoolArgs,
    CollSurplusPoolClient, Error,
};

#[contractimpl]
impl CollSurplusPool {
    pub fn bind_roles(
        env: Env,
        admin: Address,
        trove_manager: Address,
        borrower_operations: Address,
        branch_manager: Address,
    ) -> Result<(), Error> {
        auth::require_admin(&env, &admin)?;
        if storage::roles_are_bound(&env) {
            return Err(Error::RolesAlreadyBound);
        }
        if !auth::is_valid_wasm_role(&env, &trove_manager) {
            return Err(Error::InvalidTroveManager);
        }
        if !auth::is_valid_wasm_role(&env, &borrower_operations) {
            return Err(Error::InvalidBorrowerOperations);
        }
        if !auth::is_valid_wasm_role(&env, &branch_manager) {
            return Err(Error::InvalidBranchManager);
        }
        if trove_manager == borrower_operations
            || trove_manager == branch_manager
            || borrower_operations == branch_manager
        {
            return Err(Error::InvalidRoleConfiguration);
        }

        storage::bind_roles(&env, &trove_manager, &borrower_operations, &branch_manager);
        RolesBound {
            trove_manager,
            borrower_operations,
            branch_manager,
        }
        .publish(&env);
        ttl::extend_instance_ttl(&env);
        Ok(())
    }
}
