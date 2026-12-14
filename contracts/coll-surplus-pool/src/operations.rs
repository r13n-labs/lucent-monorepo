use soroban_sdk::{contractimpl, token::TokenClient, Address, Env, MuxedAddress};

use crate::{
    accounting, auth,
    events::{CollateralClaimed, SurplusAccounted},
    storage, ttl, CollSurplusPool, CollSurplusPoolArgs, CollSurplusPoolClient, Error,
};

#[contractimpl]
impl CollSurplusPool {
    /// Accounts collateral already transferred to this pool in the same protocol
    /// operation. The post-funding SAC balance must cover all claim liabilities.
    pub fn account_surplus(
        env: Env,
        operator: Address,
        account: Address,
        amount: i128,
    ) -> Result<(), Error> {
        auth::require_surplus_operator(&env, &operator)?;
        accounting::validate_account(&env, &account)?;
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }

        let previous_claimable = storage::read_claimable(&env, &account);
        let previous_total = storage::read_total_accounted(&env)?;
        let claimable = previous_claimable
            .checked_add(amount)
            .ok_or(Error::ArithmeticOverflow)?;
        let total_accounted = previous_total
            .checked_add(amount)
            .ok_or(Error::ArithmeticOverflow)?;

        // Funding happens first, but should be part of the same top-level
        // transaction so a failure here rolls the transfer back atomically.
        accounting::require_solvency(&env, total_accounted)?;
        storage::set_claimable(&env, &account, claimable);
        storage::set_total_accounted(&env, total_accounted);
        ttl::extend_claim_ttl(&env, &account)?;
        ttl::extend_instance_ttl(&env);

        SurplusAccounted {
            account,
            amount,
            claimable,
            total_accounted,
        }
        .publish(&env);
        Ok(())
    }

    /// Claims to `account` only. Both the configured BorrowerOperations contract
    /// and the beneficiary must authorize the call, so collateral cannot be
    /// redirected by a relayer.
    pub fn claim(env: Env, borrower_operations: Address, account: Address) -> Result<i128, Error> {
        auth::require_claim_authority(&env, &borrower_operations, &account)?;
        accounting::validate_account(&env, &account)?;

        let amount = storage::read_claimable(&env, &account);
        if amount <= 0 {
            return Err(Error::NoCollateralToClaim);
        }
        let previous_total = storage::read_total_accounted(&env)?;
        accounting::require_solvency(&env, previous_total)?;
        let total_accounted = previous_total
            .checked_sub(amount)
            .ok_or(Error::ArithmeticUnderflow)?;

        storage::set_claimable(&env, &account, 0);
        storage::set_total_accounted(&env, total_accounted);

        let collateral = storage::read_collateral(&env)?;
        TokenClient::new(&env, &collateral).transfer(
            &env.current_contract_address(),
            MuxedAddress::from(account.clone()),
            &amount,
        );
        accounting::require_solvency(&env, total_accounted)?;
        ttl::extend_instance_ttl(&env);

        CollateralClaimed {
            account,
            amount,
            total_accounted,
        }
        .publish(&env);
        Ok(amount)
    }
}
