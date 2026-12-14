use protocol_shared::{math::mul_div_floor, troves::TroveChange};
use soroban_sdk::{contractimpl, token::TokenClient, Address, Env};

use crate::{
    constants::{CONTRACT_VERSION, STORAGE_VERSION},
    error::Error,
    interest, storage,
    types::{AggregateDebtState, CollateralBalance, PoolRoles},
    ActivePool, ActivePoolArgs, ActivePoolClient,
};

pub(crate) fn read_balance(env: &Env) -> Result<CollateralBalance, Error> {
    let accounted = storage::read_accounted_collateral(env)?;
    let collateral_sac = storage::read_collateral_sac(env)?;
    let actual = TokenClient::new(env, &collateral_sac).balance(&env.current_contract_address());
    let surplus = actual
        .checked_sub(accounted)
        .ok_or(Error::ArithmeticOverflow)?;
    if surplus < 0 {
        return Err(Error::BalanceInvariantViolation);
    }
    Ok(CollateralBalance {
        accounted,
        actual,
        surplus,
    })
}

#[contractimpl]
impl ActivePool {
    pub fn version() -> u32 {
        CONTRACT_VERSION
    }

    pub fn storage_version(env: Env) -> Result<u32, Error> {
        let version = storage::read_storage_version(&env)?;
        if version != STORAGE_VERSION {
            return Err(Error::NotInitialized);
        }
        Ok(version)
    }

    pub fn admin(env: Env) -> Result<Address, Error> {
        storage::read_admin(&env)
    }

    pub fn collateral_sac(env: Env) -> Result<Address, Error> {
        storage::read_collateral_sac(&env)
    }

    pub fn roles_bound(env: Env) -> bool {
        storage::has_roles(&env)
    }

    pub fn roles(env: Env) -> Result<PoolRoles, Error> {
        storage::read_roles(&env)
    }

    pub fn borrower_operations(env: Env) -> Result<Address, Error> {
        Ok(storage::read_roles(&env)?.borrower_operations)
    }

    pub fn trove_manager(env: Env) -> Result<Address, Error> {
        Ok(storage::read_roles(&env)?.trove_manager)
    }

    pub fn default_pool(env: Env) -> Result<Address, Error> {
        Ok(storage::read_roles(&env)?.default_pool)
    }

    pub fn branch_manager(env: Env) -> Result<Address, Error> {
        Ok(storage::read_roles(&env)?.branch_manager)
    }

    pub fn star_usd_controller(env: Env) -> Result<Address, Error> {
        Ok(storage::read_roles(&env)?.star_usd_controller)
    }

    pub fn stability_pool_yield_split(env: Env) -> Result<i128, Error> {
        storage::stability_pool_yield_split(&env)
    }

    pub fn collateral_balance(env: Env) -> Result<CollateralBalance, Error> {
        read_balance(&env)
    }

    pub fn accounted_collateral(env: Env) -> Result<i128, Error> {
        Ok(read_balance(&env)?.accounted)
    }

    pub fn debt(env: Env) -> Result<i128, Error> {
        storage::read_debt(&env)?
            .checked_add(interest::pending_aggregate_interest(&env)?)
            .and_then(|debt| debt.checked_add(storage::batch_management_fees(&env).ok()?))
            .and_then(|debt| debt.checked_add(interest::pending_batch_management_fee(&env).ok()?))
            .ok_or(Error::ArithmeticOverflow)
    }

    pub fn pool_totals(env: Env) -> Result<protocol_shared::pools::PoolTotals, Error> {
        Ok(protocol_shared::pools::PoolTotals {
            debt: Self::debt(env.clone())?,
            collateral: Self::accounted_collateral(env)?,
        })
    }

    pub fn aggregate_debt_state(env: Env) -> Result<AggregateDebtState, Error> {
        Ok(AggregateDebtState {
            recorded_debt: storage::read_debt(&env)?,
            weighted_debt_sum: storage::weighted_debt_sum(&env)?,
            last_update_at: storage::last_debt_update_at(&env)?,
            batch_management_fees: storage::batch_management_fees(&env)?,
            weighted_batch_fee_sum: storage::weighted_batch_management_fee_sum(&env)?,
            last_batch_fee_update_at: storage::last_batch_fee_update_at(&env)?,
            total_debt_taken: storage::total_debt_taken(&env)?,
            shutdown_at: storage::shutdown_at(&env)?.unwrap_or(0),
        })
    }

    pub fn total_debt_taken(env: Env) -> Result<i128, Error> {
        storage::total_debt_taken(&env)
    }

    pub fn shutdown_at(env: Env) -> Result<u64, Error> {
        Ok(storage::shutdown_at(&env)?.unwrap_or(0))
    }

    /// Approximate post-change average rate used to quote an upfront fee.
    /// The caller must pass a zero upfront fee to avoid circular accounting.
    pub fn approximate_average_rate(env: Env, change: TroveChange) -> Result<i128, Error> {
        if change.upfront_fee != 0 || change.debt_increase < 0 || change.debt_decrease < 0 {
            return Err(Error::InvalidTroveChange);
        }
        if storage::shutdown_at(&env)?.is_some() {
            return Ok(0);
        }
        let debt = storage::read_debt(&env)?
            .checked_add(interest::pending_aggregate_interest(&env)?)
            .and_then(|value| value.checked_add(change.redist_debt_gain))
            .and_then(|value| value.checked_add(change.debt_increase))
            .and_then(|value| value.checked_add(change.accrued_batch_management_fee))
            .and_then(|value| value.checked_sub(change.debt_decrease))
            .ok_or(Error::ArithmeticOverflow)?;
        if debt <= 0 {
            return Ok(0);
        }
        let weighted = interest::apply_weight_change(
            storage::weighted_debt_sum(&env)?,
            change.old_weighted_recorded_debt,
            change.new_weighted_recorded_debt,
        )?;
        mul_div_floor(&env, weighted, 1, debt).map_err(|_| Error::ArithmeticOverflow)
    }
}
