use protocol_shared::pools::ActivePoolClient;
use soroban_sdk::{contractimpl, token::TokenClient, Address, Env, MuxedAddress};

use crate::{
    accounting, auth,
    events::{CollateralReceived, CollateralSent, DebtDecreased, DebtIncreased},
    storage, ttl, DefaultPool, DefaultPoolArgs, DefaultPoolClient, Error,
};

fn require_positive(amount: i128) -> Result<(), Error> {
    if amount <= 0 {
        Err(Error::InvalidAmount)
    } else {
        Ok(())
    }
}

#[contractimpl]
impl DefaultPool {
    /// Accounts collateral already transferred from ActivePool in the same
    /// top-level invocation.
    pub fn receive_collateral(env: Env, operator: Address, amount: i128) -> Result<(), Error> {
        require_positive(amount)?;
        auth::require_active_pool(&env, &operator)?;
        let accounted = storage::accounted_collateral(&env)?
            .checked_add(amount)
            .ok_or(Error::ArithmeticOverflow)?;
        accounting::require_solvent(&env, accounted)?;
        storage::set_accounted_collateral(&env, accounted);
        CollateralReceived {
            amount,
            accounted_collateral: accounted,
        }
        .publish(&env);
        ttl::extend_instance_ttl(&env);
        Ok(())
    }

    /// Returns redistributed collateral to ActivePool and accounts both pools
    /// atomically. Only TroveManager can initiate this movement.
    pub fn send_to_active_pool(env: Env, operator: Address, amount: i128) -> Result<(), Error> {
        require_positive(amount)?;
        auth::require_trove_manager(&env, &operator)?;
        let accounted = storage::accounted_collateral(&env)?
            .checked_sub(amount)
            .ok_or(Error::ArithmeticOverflow)?;
        if accounted < 0 {
            return Err(Error::InsufficientAccountedCollateral);
        }
        accounting::require_solvent(&env, storage::accounted_collateral(&env)?)?;

        storage::set_accounted_collateral(&env, accounted);
        let active_pool = storage::active_pool(&env)?;
        TokenClient::new(&env, &storage::collateral_sac(&env)?).transfer(
            &env.current_contract_address(),
            MuxedAddress::from(active_pool.clone()),
            &amount,
        );
        ActivePoolClient::new(&env, &active_pool)
            .account_received(&env.current_contract_address(), &amount);
        accounting::require_solvent(&env, accounted)?;

        CollateralSent {
            amount,
            accounted_collateral: accounted,
        }
        .publish(&env);
        ttl::extend_instance_ttl(&env);
        Ok(())
    }

    pub fn increase_debt(env: Env, operator: Address, amount: i128) -> Result<i128, Error> {
        require_positive(amount)?;
        auth::require_trove_manager(&env, &operator)?;
        let debt = storage::debt(&env)?
            .checked_add(amount)
            .ok_or(Error::ArithmeticOverflow)?;
        storage::set_debt(&env, debt);
        DebtIncreased { amount, debt }.publish(&env);
        ttl::extend_instance_ttl(&env);
        Ok(debt)
    }

    pub fn decrease_debt(env: Env, operator: Address, amount: i128) -> Result<i128, Error> {
        require_positive(amount)?;
        auth::require_trove_manager(&env, &operator)?;
        let debt = storage::debt(&env)?
            .checked_sub(amount)
            .ok_or(Error::ArithmeticOverflow)?;
        if debt < 0 {
            return Err(Error::InsufficientDebt);
        }
        storage::set_debt(&env, debt);
        DebtDecreased { amount, debt }.publish(&env);
        ttl::extend_instance_ttl(&env);
        Ok(debt)
    }
}
