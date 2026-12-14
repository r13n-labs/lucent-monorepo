use protocol_shared::{
    branch::StabilityPoolClient,
    math::{annual_interest_ceil, mul_div_floor},
    stablecoin::StarUsdControllerClient,
    troves::{BatchFeePayout, TroveChange, RATE_SCALE},
};
use soroban_sdk::{contractimpl, Address, Env, Vec};

use crate::{
    auth,
    error::Error,
    events::{AggregateDebtUpdated, AggregateInterestMinted, BatchFeeMinted},
    storage, ttl, ActivePool, ActivePoolArgs, ActivePoolClient,
};

fn arithmetic_error<T>(result: Result<T, protocol_shared::math::MathError>) -> Result<T, Error> {
    result.map_err(|_| Error::ArithmeticOverflow)
}

fn require_nonnegative_change(change: &TroveChange) -> Result<(), Error> {
    let amounts = [
        change.collateral_increase,
        change.collateral_decrease,
        change.debt_increase,
        change.debt_decrease,
        change.upfront_fee,
        change.redist_collateral_gain,
        change.redist_debt_gain,
        change.accrued_batch_management_fee,
        change.old_weighted_recorded_debt,
        change.new_weighted_recorded_debt,
        change.old_weighted_batch_fee,
        change.new_weighted_batch_fee,
    ];
    if amounts.iter().any(|amount| *amount < 0) {
        return Err(Error::InvalidTroveChange);
    }
    if change.collateral_increase > 0 && change.collateral_decrease > 0 {
        return Err(Error::InvalidTroveChange);
    }
    if change.debt_increase > 0 && change.debt_decrease > 0 {
        return Err(Error::InvalidTroveChange);
    }
    Ok(())
}

pub(crate) fn accrual_timestamp(env: &Env) -> Result<u64, Error> {
    Ok(storage::shutdown_at(env)?.unwrap_or(env.ledger().timestamp()))
}

pub(crate) fn pending_aggregate_interest(env: &Env) -> Result<i128, Error> {
    let end = accrual_timestamp(env)?;
    let start = storage::last_debt_update_at(env)?;
    let elapsed = end.checked_sub(start).ok_or(Error::InvalidAggregateState)?;
    arithmetic_error(annual_interest_ceil(
        env,
        storage::weighted_debt_sum(env)?,
        1,
        elapsed,
    ))
}

pub(crate) fn pending_batch_management_fee(env: &Env) -> Result<i128, Error> {
    let end = accrual_timestamp(env)?;
    let start = storage::last_batch_fee_update_at(env)?;
    let elapsed = end.checked_sub(start).ok_or(Error::InvalidAggregateState)?;
    arithmetic_error(annual_interest_ceil(
        env,
        storage::weighted_batch_management_fee_sum(env)?,
        1,
        elapsed,
    ))
}

fn add(value: i128, amount: i128) -> Result<i128, Error> {
    value.checked_add(amount).ok_or(Error::ArithmeticOverflow)
}

fn sub_nonnegative(value: i128, amount: i128) -> Result<i128, Error> {
    let result = value.checked_sub(amount).ok_or(Error::ArithmeticOverflow)?;
    if result < 0 {
        Err(Error::InvalidAggregateState)
    } else {
        Ok(result)
    }
}

pub(crate) fn apply_weight_change(current: i128, old: i128, new: i128) -> Result<i128, Error> {
    add(sub_nonnegative(current, old)?, new)
}

#[cfg(test)]
mod tests {
    use super::*;
    use protocol_shared::math::MAX_PROTOCOL_AMOUNT;

    #[test]
    fn weight_replacement_avoids_transient_overflow_and_preserves_invariants() {
        let max_weight = MAX_PROTOCOL_AMOUNT.checked_mul(RATE_SCALE).unwrap();

        assert_eq!(
            apply_weight_change(max_weight, max_weight, max_weight),
            Ok(max_weight)
        );
        assert_eq!(
            apply_weight_change(0, 1, 1),
            Err(Error::InvalidAggregateState)
        );
        assert_eq!(
            apply_weight_change(i128::MAX, 0, 1),
            Err(Error::ArithmeticOverflow)
        );
    }
}

#[derive(Copy, Clone)]
enum StabilityPoolDelivery {
    Callback,
    ReturnOnly,
}

fn mint_interest(
    env: &Env,
    amount: i128,
    stability_pool_delivery: StabilityPoolDelivery,
) -> Result<i128, Error> {
    if amount == 0 {
        return Ok(0);
    }

    let roles = storage::read_roles(env)?;
    let stability_pool_yield_split = storage::stability_pool_yield_split(env)?;
    if !(0..=RATE_SCALE).contains(&stability_pool_yield_split) {
        return Err(Error::InvalidRiskParameters);
    }
    let stability_pool_yield = arithmetic_error(mul_div_floor(
        env,
        amount,
        stability_pool_yield_split,
        RATE_SCALE,
    ))?;
    let router_amount = sub_nonnegative(amount, stability_pool_yield)?;
    let controller = StarUsdControllerClient::new(env, &roles.star_usd_controller);
    let operator = env.current_contract_address();

    if router_amount > 0 {
        controller.mint(&operator, &roles.interest_router, &router_amount);
    }
    if stability_pool_yield > 0 {
        controller.mint(&operator, &roles.stability_pool, &stability_pool_yield);
        if matches!(stability_pool_delivery, StabilityPoolDelivery::Callback) {
            StabilityPoolClient::new(env, &roles.stability_pool)
                .trigger_yield(&operator, &stability_pool_yield);
        }
    }
    AggregateInterestMinted {
        amount,
        stability_pool_yield,
        router_amount,
    }
    .publish(env);
    Ok(stability_pool_yield)
}

fn settle_aggregate_interest(
    env: &Env,
    stability_pool_delivery: StabilityPoolDelivery,
) -> Result<(i128, i128), Error> {
    let pending = pending_aggregate_interest(env)?;
    let debt = add(storage::read_debt(env)?, pending)?;
    storage::set_debt(env, debt);
    storage::set_last_debt_update_at(env, accrual_timestamp(env)?);
    let stability_pool_yield = mint_interest(env, pending, stability_pool_delivery)?;
    ttl::extend_instance_ttl(env);
    Ok((pending, stability_pool_yield))
}

fn mint_batch_fee(env: &Env, manager: &Address, amount: i128) -> Result<(), Error> {
    if amount == 0 {
        return Ok(());
    }
    let roles = storage::read_roles(env)?;
    StarUsdControllerClient::new(env, &roles.star_usd_controller).mint(
        &env.current_contract_address(),
        manager,
        &amount,
    );
    BatchFeeMinted {
        batch_manager: manager.clone(),
        amount,
    }
    .publish(env);
    Ok(())
}

/// Settles aggregate interest and management-fee state before any trove
/// mutation. Storage is written before external callbacks; a failed callback
/// reverts the complete Soroban invocation.
pub(crate) fn account_for_change(
    env: &Env,
    change: &TroveChange,
    fee_payouts: &Vec<BatchFeePayout>,
) -> Result<i128, Error> {
    require_nonnegative_change(change)?;
    if fee_payouts.len() > 2 {
        return Err(Error::InvalidTroveChange);
    }
    let mut payout_total = 0_i128;
    for payout in fee_payouts.iter() {
        if payout.amount <= 0 {
            return Err(Error::InvalidTroveChange);
        }
        payout_total = payout_total
            .checked_add(payout.amount)
            .ok_or(Error::ArithmeticOverflow)?;
    }
    if payout_total != change.accrued_batch_management_fee {
        return Err(Error::MissingBatchManager);
    }
    if storage::shutdown_at(env)?.is_some() && (change.debt_increase > 0 || change.upfront_fee > 0)
    {
        return Err(Error::ProtocolShutdown);
    }

    let now = accrual_timestamp(env)?;
    let pending_interest = pending_aggregate_interest(env)?;
    let pending_batch_fee = pending_batch_management_fee(env)?;

    let mut debt = add(storage::read_debt(env)?, pending_interest)?;
    debt = add(debt, change.accrued_batch_management_fee)?;
    debt = add(debt, change.upfront_fee)?;
    debt = add(debt, change.redist_debt_gain)?;
    debt = add(debt, change.debt_increase)?;
    debt = sub_nonnegative(debt, change.debt_decrease)?;

    let weighted_debt = apply_weight_change(
        storage::weighted_debt_sum(env)?,
        change.old_weighted_recorded_debt,
        change.new_weighted_recorded_debt,
    )?;

    let mut batch_fees = add(storage::batch_management_fees(env)?, pending_batch_fee)?;
    batch_fees = sub_nonnegative(batch_fees, change.accrued_batch_management_fee)?;
    let weighted_batch_fees = apply_weight_change(
        storage::weighted_batch_management_fee_sum(env)?,
        change.old_weighted_batch_fee,
        change.new_weighted_batch_fee,
    )?;

    let mut total_debt_taken = add(storage::total_debt_taken(env)?, change.debt_increase)?;
    total_debt_taken = total_debt_taken.saturating_sub(change.debt_decrease);

    storage::set_debt(env, debt);
    storage::set_weighted_debt_sum(env, weighted_debt);
    storage::set_last_debt_update_at(env, now);
    storage::set_batch_management_fees(env, batch_fees);
    storage::set_weighted_batch_management_fee_sum(env, weighted_batch_fees);
    storage::set_last_batch_fee_update_at(env, now);
    storage::set_total_debt_taken(env, total_debt_taken);

    mint_interest(
        env,
        add(pending_interest, change.upfront_fee)?,
        StabilityPoolDelivery::Callback,
    )?;
    for payout in fee_payouts.iter() {
        mint_batch_fee(env, &payout.manager, payout.amount)?;
    }

    AggregateDebtUpdated {
        recorded_debt: debt,
        weighted_debt_sum: weighted_debt,
    }
    .publish(env);
    ttl::extend_instance_ttl(env);
    Ok(debt)
}

pub(crate) fn settle_for_shutdown(env: &Env) -> Result<i128, Error> {
    let now = env.ledger().timestamp();
    let pending_interest = pending_aggregate_interest(env)?;
    let pending_batch_fee = pending_batch_management_fee(env)?;
    let debt = add(storage::read_debt(env)?, pending_interest)?;
    let batch_fees = add(storage::batch_management_fees(env)?, pending_batch_fee)?;

    storage::set_debt(env, debt);
    storage::set_last_debt_update_at(env, now);
    storage::set_batch_management_fees(env, batch_fees);
    storage::set_last_batch_fee_update_at(env, now);
    mint_interest(env, pending_interest, StabilityPoolDelivery::Callback)?;
    Ok(debt)
}

#[contractimpl]
impl ActivePool {
    pub fn pending_interest(env: Env) -> Result<i128, Error> {
        pending_aggregate_interest(&env)
    }

    pub fn pending_batch_fee(env: Env) -> Result<i128, Error> {
        pending_batch_management_fee(&env)
    }

    pub fn account_for_trove_change(
        env: Env,
        operator: Address,
        change: TroveChange,
        batch_manager: Option<Address>,
    ) -> Result<i128, Error> {
        auth::require_debt_operator(&env, &operator)?;
        let mut fee_payouts = Vec::new(&env);
        if change.accrued_batch_management_fee > 0 {
            fee_payouts.push_back(BatchFeePayout {
                manager: batch_manager.ok_or(Error::MissingBatchManager)?,
                amount: change.accrued_batch_management_fee,
            });
        }
        account_for_change(&env, &change, &fee_payouts)
    }

    /// Settles a complete batch transition in one ActivePool invocation.
    ///
    /// Moving between a batch and individual accounting previously called
    /// this contract twice, which made a one-trove exit exceed Stellar's
    /// testnet CPU budget. The bounded payout list preserves exact manager
    /// fees while aggregate debt and interest are settled only once.
    pub fn account_for_batch_change(
        env: Env,
        operator: Address,
        change: TroveChange,
        fee_payouts: Vec<BatchFeePayout>,
    ) -> Result<i128, Error> {
        auth::require_debt_operator(&env, &operator)?;
        account_for_change(&env, &change, &fee_payouts)
    }

    /// Ebisu-compatible aggregate-interest checkpoint. The Stability Pool
    /// share is delivered through the normal ActivePool -> StabilityPool
    /// callback used by protocol operations outside StabilityPool.
    pub fn mint_agg_interest(env: Env, operator: Address) -> Result<i128, Error> {
        auth::require_interest_operator(&env, &operator)?;
        let (pending, _) = settle_aggregate_interest(&env, StabilityPoolDelivery::Callback)?;
        Ok(pending)
    }

    /// Deprecated rolling-upgrade alias for the pre-v5 selector.
    ///
    /// Keep this for one release so an older BranchManager can still settle
    /// interest after ActivePool is upgraded. New integrations must use
    /// `mint_agg_interest`.
    pub fn mint_pending_interest(env: Env, operator: Address) -> Result<i128, Error> {
        Self::mint_agg_interest(env, operator)
    }

    /// Soroban-specific no-callback checkpoint for StabilityPool entry and
    /// exit. Calling the normal path from StabilityPool would attempt
    /// StabilityPool -> ActivePool -> StabilityPool contract re-entry.
    ///
    /// The exact Stability Pool share is minted before it is returned. The
    /// caller must allocate the returned amount against its pre-mutation
    /// deposit snapshots in the same atomic invocation.
    pub fn mint_agg_interest_for_sp(env: Env, operator: Address) -> Result<i128, Error> {
        auth::require_stability_pool(&env, &operator)?;
        let (_, stability_pool_yield) =
            settle_aggregate_interest(&env, StabilityPoolDelivery::ReturnOnly)?;
        Ok(stability_pool_yield)
    }
}
