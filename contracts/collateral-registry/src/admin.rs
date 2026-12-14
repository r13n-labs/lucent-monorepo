use soroban_sdk::{contractimpl, panic_with_error, Address, Env, Vec};

use crate::{
    auth,
    error::Error,
    events::{
        BranchFactorySet, LucentAdminProposed, LucentAdminTransferred, PauseGuardianChanged,
        RegistryInitialized,
    },
    storage, ttl, validation, CollateralRegistry, CollateralRegistryArgs, CollateralRegistryClient,
};

#[contractimpl]
impl CollateralRegistry {
    pub fn __constructor(
        env: Env,
        star_usd: Address,
        lucent_admin: Address,
        initial_collaterals: Vec<Address>,
    ) {
        if !matches!(
            star_usd.executable(),
            Some(soroban_sdk::Executable::StellarAsset)
        ) {
            panic_with_error!(&env, Error::InvalidStarUSD);
        }
        if !auth::is_valid_admin(&lucent_admin) {
            panic_with_error!(&env, Error::InvalidLucentAdmin);
        }
        if let Err(error) =
            validation::validate_initial_collaterals(&star_usd, &initial_collaterals)
        {
            panic_with_error!(&env, error);
        }

        lucent_admin.require_auth();
        storage::initialize(&env, &star_usd, &lucent_admin, &initial_collaterals);

        RegistryInitialized {
            star_usd,
            lucent_admin,
            initial_collaterals,
        }
        .publish(&env);
        ttl::extend_instance_ttl(&env);
    }

    pub fn propose_lucent_admin(env: Env, admin: Address, new_admin: Address) -> Result<(), Error> {
        auth::require_lucent_admin(&env, &admin)?;
        if new_admin == admin || !auth::is_valid_admin(&new_admin) {
            return Err(Error::InvalidLucentAdmin);
        }

        storage::propose_lucent_admin(&env, &new_admin);
        LucentAdminProposed {
            current_admin: admin,
            pending_admin: new_admin,
        }
        .publish(&env);
        ttl::extend_instance_ttl(&env);
        Ok(())
    }

    pub fn accept_lucent_admin(env: Env, pending_admin: Address) -> Result<(), Error> {
        if storage::read_pending_lucent_admin(&env)? != pending_admin {
            return Err(Error::NotPendingLucentAdmin);
        }
        pending_admin.require_auth();

        let old_admin = storage::accept_lucent_admin(&env, &pending_admin)?;
        if storage::transfer_default_pause_guardian(&env, &old_admin, &pending_admin) {
            PauseGuardianChanged {
                old_guardian: old_admin.clone(),
                new_guardian: pending_admin.clone(),
            }
            .publish(&env);
        }
        LucentAdminTransferred {
            new_admin: pending_admin,
            old_admin,
        }
        .publish(&env);
        ttl::extend_instance_ttl(&env);
        Ok(())
    }

    pub fn set_pause_guardian(
        env: Env,
        admin: Address,
        new_guardian: Address,
    ) -> Result<(), Error> {
        auth::require_lucent_admin(&env, &admin)?;
        if !auth::is_valid_admin(&new_guardian) {
            return Err(Error::InvalidPauseGuardian);
        }
        let old_guardian = storage::read_pause_guardian(&env)?;
        storage::set_pause_guardian(&env, &new_guardian);
        PauseGuardianChanged {
            old_guardian,
            new_guardian,
        }
        .publish(&env);
        ttl::extend_instance_ttl(&env);
        Ok(())
    }

    pub fn set_branch_factory(
        env: Env,
        admin: Address,
        branch_factory: Address,
    ) -> Result<(), Error> {
        auth::require_lucent_admin(&env, &admin)?;
        if storage::has_branch_factory(&env) {
            return Err(Error::BranchFactoryAlreadySet);
        }
        if !auth::is_valid_wasm_contract(&env, &branch_factory) {
            return Err(Error::InvalidBranchFactory);
        }

        storage::set_branch_factory(&env, &branch_factory);
        BranchFactorySet { branch_factory }.publish(&env);
        ttl::extend_instance_ttl(&env);
        Ok(())
    }
}
