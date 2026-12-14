use soroban_sdk::{contractimpl, token::TokenClient, Address, Env, MuxedAddress};

use crate::{
    auth,
    error::Error,
    events::{CollateralDeposited, CollateralWithdrawn},
    queries, storage, ttl, ActivePool, ActivePoolArgs, ActivePoolClient,
};
use protocol_shared::pools::DefaultPoolClient;

fn require_positive(amount: i128) -> Result<(), Error> {
    if amount <= 0 {
        Err(Error::InvalidAmount)
    } else {
        Ok(())
    }
}

#[contractimpl]
impl ActivePool {
    /// Pulls collateral into custody and updates accounting atomically.
    ///
    /// `operator` must be BorrowerOperations or DefaultPool, and `from` must
    /// authorize the exact invocation. This intentionally combines Ebisu's
    /// transfer and accounting steps so accounting cannot be increased without
    /// a real SAC balance increase.
    pub fn deposit(env: Env, operator: Address, from: Address, amount: i128) -> Result<(), Error> {
        require_positive(amount)?;
        auth::require_depositor(&env, &operator)?;
        if from == env.current_contract_address() {
            return Err(Error::InvalidTransferParty);
        }
        from.require_auth();

        let before = queries::read_balance(&env)?;
        let new_accounted = before
            .accounted
            .checked_add(amount)
            .ok_or(Error::ArithmeticOverflow)?;
        let expected_actual = before
            .actual
            .checked_add(amount)
            .ok_or(Error::ArithmeticOverflow)?;

        let token = TokenClient::new(&env, &storage::read_collateral_sac(&env)?);
        token.transfer(
            &from,
            MuxedAddress::from(env.current_contract_address()),
            &amount,
        );
        let actual = token.balance(&env.current_contract_address());
        if actual != expected_actual || actual < new_accounted {
            return Err(Error::TokenBalanceMismatch);
        }

        storage::set_accounted_collateral(&env, new_accounted);
        CollateralDeposited {
            operator,
            from,
            amount,
            accounted_collateral: new_accounted,
        }
        .publish(&env);
        ttl::extend_instance_ttl(&env);
        Ok(())
    }

    /// Accounts collateral already transferred by the configured DefaultPool.
    /// A raw-balance solvency check prevents unfunded accounting.
    pub fn account_received(env: Env, operator: Address, amount: i128) -> Result<(), Error> {
        require_positive(amount)?;
        auth::require_default_pool(&env, &operator)?;

        let before = queries::read_balance(&env)?;
        let new_accounted = before
            .accounted
            .checked_add(amount)
            .ok_or(Error::ArithmeticOverflow)?;
        let token = TokenClient::new(&env, &storage::read_collateral_sac(&env)?);
        if token.balance(&env.current_contract_address()) < new_accounted {
            return Err(Error::TokenBalanceMismatch);
        }

        storage::set_accounted_collateral(&env, new_accounted);
        CollateralDeposited {
            operator: operator.clone(),
            from: operator,
            amount,
            accounted_collateral: new_accounted,
        }
        .publish(&env);
        ttl::extend_instance_ttl(&env);
        Ok(())
    }

    /// Sends collateral from custody while preserving both recorded and raw
    /// SAC balance invariants.
    pub fn withdraw(env: Env, operator: Address, to: Address, amount: i128) -> Result<(), Error> {
        require_positive(amount)?;
        auth::require_withdrawer(&env, &operator)?;
        if to == env.current_contract_address() {
            return Err(Error::InvalidTransferParty);
        }

        let before = queries::read_balance(&env)?;
        let new_accounted = before
            .accounted
            .checked_sub(amount)
            .ok_or(Error::ArithmeticOverflow)?;
        if new_accounted < 0 {
            return Err(Error::InsufficientAccountedCollateral);
        }
        let expected_actual = before
            .actual
            .checked_sub(amount)
            .ok_or(Error::InsufficientActualCollateral)?;

        let token = TokenClient::new(&env, &storage::read_collateral_sac(&env)?);
        token.transfer(
            &env.current_contract_address(),
            MuxedAddress::from(to.clone()),
            &amount,
        );
        let actual = token.balance(&env.current_contract_address());
        if actual != expected_actual || actual < new_accounted {
            return Err(Error::TokenBalanceMismatch);
        }

        storage::set_accounted_collateral(&env, new_accounted);
        CollateralWithdrawn {
            operator,
            to,
            amount,
            accounted_collateral: new_accounted,
        }
        .publish(&env);
        ttl::extend_instance_ttl(&env);
        Ok(())
    }

    /// Moves active collateral to the configured DefaultPool and accounts the
    /// receiving pool in the same atomic invocation.
    pub fn send_to_default_pool(env: Env, operator: Address, amount: i128) -> Result<(), Error> {
        require_positive(amount)?;
        auth::require_default_pool_sender(&env, &operator)?;

        let before = queries::read_balance(&env)?;
        let new_accounted = before
            .accounted
            .checked_sub(amount)
            .ok_or(Error::ArithmeticOverflow)?;
        if new_accounted < 0 {
            return Err(Error::InsufficientAccountedCollateral);
        }

        storage::set_accounted_collateral(&env, new_accounted);
        let default_pool = storage::read_roles(&env)?.default_pool;
        let token = TokenClient::new(&env, &storage::read_collateral_sac(&env)?);
        token.transfer(
            &env.current_contract_address(),
            MuxedAddress::from(default_pool.clone()),
            &amount,
        );
        DefaultPoolClient::new(&env, &default_pool)
            .receive_collateral(&env.current_contract_address(), &amount);

        let actual = token.balance(&env.current_contract_address());
        if actual < new_accounted {
            return Err(Error::TokenBalanceMismatch);
        }
        CollateralWithdrawn {
            operator,
            to: default_pool,
            amount,
            accounted_collateral: new_accounted,
        }
        .publish(&env);
        ttl::extend_instance_ttl(&env);
        Ok(())
    }
}
