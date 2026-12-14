use protocol_shared::{
    branch::BranchManagerClient,
    math::{annual_interest_floor, collateral_ratio, mul_div_ceil},
    pools::{ActivePoolClient, DefaultPoolClient},
    troves::{Adjustment, RiskParameters, TroveChange, TroveManagerClient, RATE_SCALE},
};
use soroban_sdk::Env;

use crate::{error::Error, storage};

pub(crate) fn math<T>(result: Result<T, protocol_shared::math::MathError>) -> Result<T, Error> {
    result.map_err(|_| Error::ArithmeticOverflow)
}

pub(crate) fn parameters(env: &Env) -> Result<RiskParameters, Error> {
    Ok(BranchManagerClient::new(env, &storage::roles(env)?.branch_manager).risk_parameters())
}

pub(crate) fn price(env: &Env) -> Result<i128, Error> {
    let roles = storage::roles(env)?;
    let fetched = BranchManagerClient::new(env, &roles.branch_manager).fetch_price();
    if fetched.new_failure {
        // Reverting the enclosing operation rolls back the just-detected
        // shutdown and the price feed's permanent mode, as in Ebisu.
        return Err(Error::NewPriceFeedFailureDetected);
    }
    let price = fetched.price.price;
    if price <= 0 {
        Err(Error::InvalidAmount)
    } else {
        Ok(price)
    }
}

pub(crate) fn require_rate(rate: i128, parameters: &RiskParameters) -> Result<(), Error> {
    if rate < parameters.minimum_annual_interest_rate
        || rate > parameters.maximum_annual_interest_rate
    {
        Err(Error::InvalidInterestRate)
    } else {
        Ok(())
    }
}

pub(crate) fn require_minting(env: &Env) -> Result<(), Error> {
    let roles = storage::roles(env)?;
    if !BranchManagerClient::new(env, &roles.branch_manager).minting_debt_allowed() {
        Err(Error::MintingDebtPaused)
    } else {
        Ok(())
    }
}

/// Emergency pause blocks every new opening. The sole exception is the first
/// admin-owned trove while the branch is in its distinct bootstrap state.
/// Once bootstrap completes, pausing has no admin bypass.
pub(crate) fn require_opening(env: &Env, owner: &soroban_sdk::Address) -> Result<(), Error> {
    let roles = storage::roles(env)?;
    let branch = BranchManagerClient::new(env, &roles.branch_manager);
    if branch.shutdown_time() != 0 {
        return Err(Error::ProtocolShutdown);
    }
    if branch.minting_debt_allowed() {
        return Ok(());
    }
    if !branch.bootstrapping() {
        return Err(Error::MintingDebtPaused);
    }
    if storage::admin(env)? != *owner {
        return Err(Error::BootstrapAdminOnly);
    }
    if TroveManagerClient::new(env, &roles.trove_manager).active_count() != 0 {
        return Err(Error::MintingDebtPaused);
    }
    Ok(())
}

pub(crate) fn shutdown(env: &Env) -> Result<bool, Error> {
    Ok(ActivePoolClient::new(env, &storage::roles(env)?.active_pool).shutdown_at() != 0)
}

pub(crate) fn quote_upfront_fee(
    env: &Env,
    debt_basis: i128,
    change: &TroveChange,
    parameters: &RiskParameters,
) -> Result<i128, Error> {
    if debt_basis == 0 {
        return Ok(0);
    }
    let average_rate = ActivePoolClient::new(env, &storage::roles(env)?.active_pool)
        .approximate_average_rate(change);
    math(annual_interest_floor(
        env,
        debt_basis,
        average_rate,
        parameters.upfront_interest_period,
    ))
}

pub(crate) fn require_fee(fee: i128, maximum: i128) -> Result<(), Error> {
    if maximum < 0 || fee > maximum {
        Err(Error::UpfrontFeeTooHigh)
    } else {
        Ok(())
    }
}

pub(crate) fn require_trove_ratio(
    env: &Env,
    collateral: i128,
    debt: i128,
    price: i128,
    required: i128,
) -> Result<(), Error> {
    if math(collateral_ratio(env, collateral, debt, price))? < required {
        Err(Error::BelowMinimumCollateralRatio)
    } else {
        Ok(())
    }
}

pub(crate) fn require_system_ratio(
    env: &Env,
    collateral_increase: i128,
    collateral_decrease: i128,
    debt_increase: i128,
    debt_decrease: i128,
    price: i128,
    required: i128,
) -> Result<(), Error> {
    let roles = storage::roles(env)?;
    let active = ActivePoolClient::new(env, &roles.active_pool);
    let default = DefaultPoolClient::new(env, &roles.default_pool);
    let collateral = active
        .accounted_collateral()
        .checked_add(default.accounted_collateral())
        .and_then(|value| value.checked_add(collateral_increase))
        .and_then(|value| value.checked_sub(collateral_decrease))
        .ok_or(Error::ArithmeticOverflow)?;
    let debt = active
        .debt()
        .checked_add(default.debt())
        .and_then(|value| value.checked_add(debt_increase))
        .and_then(|value| value.checked_sub(debt_decrease))
        .ok_or(Error::ArithmeticOverflow)?;
    if collateral < 0 || debt < 0 {
        return Err(Error::ArithmeticOverflow);
    }
    if math(collateral_ratio(env, collateral, debt, price))? < required {
        Err(Error::BelowCriticalCollateralRatio)
    } else {
        Ok(())
    }
}

/// Enforces Ebisu/Liquity recovery-mode behavior for one borrower adjustment.
///
/// In normal mode, an adjustment may not pull the branch below CCR. Below CCR,
/// new borrowing and upfront-fee debt must restore CCR, while a collateral
/// withdrawal is allowed only when accompanied by at least the same USD value
/// of debt repayment. This keeps useful deleveraging available during stress.
pub(crate) fn require_adjustment_system_ratio(
    env: &Env,
    adjustment: &Adjustment,
    upfront_fee: i128,
    price: i128,
    required: i128,
) -> Result<(), Error> {
    let roles = storage::roles(env)?;
    let active = ActivePoolClient::new(env, &roles.active_pool);
    let default = DefaultPoolClient::new(env, &roles.default_pool);
    let current_collateral = active
        .accounted_collateral()
        .checked_add(default.accounted_collateral())
        .ok_or(Error::ArithmeticOverflow)?;
    let current_debt = active
        .debt()
        .checked_add(default.debt())
        .ok_or(Error::ArithmeticOverflow)?;
    let new_collateral = current_collateral
        .checked_add(adjustment.collateral_deposit)
        .and_then(|value| value.checked_sub(adjustment.collateral_withdrawal))
        .ok_or(Error::ArithmeticOverflow)?;
    let new_debt = current_debt
        .checked_add(adjustment.debt_increase)
        .and_then(|value| value.checked_add(upfront_fee))
        .and_then(|value| value.checked_sub(adjustment.debt_repayment))
        .ok_or(Error::ArithmeticOverflow)?;
    if new_collateral < 0 || new_debt < 0 {
        return Err(Error::ArithmeticOverflow);
    }

    let current_ratio = math(collateral_ratio(
        env,
        current_collateral,
        current_debt,
        price,
    ))?;
    let new_ratio = math(collateral_ratio(env, new_collateral, new_debt, price))?;
    if current_ratio >= required {
        return if new_ratio >= required {
            Ok(())
        } else {
            Err(Error::BelowCriticalCollateralRatio)
        };
    }

    if (adjustment.debt_increase > 0 || upfront_fee > 0) && new_ratio < required {
        return Err(Error::BelowCriticalCollateralRatio);
    }
    if adjustment.collateral_withdrawal > 0 {
        let withdrawal_value = math(mul_div_ceil(
            env,
            adjustment.collateral_withdrawal,
            price,
            RATE_SCALE,
        ))?;
        if adjustment.debt_repayment < withdrawal_value {
            return Err(Error::BelowCriticalCollateralRatio);
        }
    }
    Ok(())
}

pub(crate) fn require_debt_cap(
    env: &Env,
    debt_increase: i128,
    parameters: &RiskParameters,
) -> Result<(), Error> {
    let total = ActivePoolClient::new(env, &storage::roles(env)?.active_pool)
        .total_debt_taken()
        .checked_add(debt_increase)
        .ok_or(Error::ArithmeticOverflow)?;
    if total > parameters.debt_cap {
        Err(Error::DebtCapExceeded)
    } else {
        Ok(())
    }
}

pub(crate) fn weighted(debt: i128, rate: i128) -> Result<i128, Error> {
    debt.checked_mul(rate).ok_or(Error::ArithmeticOverflow)
}

pub(crate) fn required_ratio(parameters: &RiskParameters, in_batch: bool) -> Result<i128, Error> {
    if in_batch {
        parameters
            .minimum_collateral_ratio
            .checked_add(parameters.batch_collateral_ratio_buffer)
            .ok_or(Error::ArithmeticOverflow)
    } else {
        Ok(parameters.minimum_collateral_ratio)
    }
}
