use protocol_shared::{
    math::{annual_interest_floor, mul_div_floor},
    pools::ActivePoolClient,
    troves::{Batch, LatestBatch, LatestTrove, Trove, RATE_SCALE},
};
use soroban_sdk::Env;

use crate::{error::Error, storage};

fn math<T>(result: Result<T, protocol_shared::math::MathError>) -> Result<T, Error> {
    result.map_err(|_| Error::ArithmeticOverflow)
}

fn accrual_end(env: &Env) -> Result<(u64, bool), Error> {
    let roles = storage::roles(env)?;
    let shutdown = ActivePoolClient::new(env, &roles.active_pool).shutdown_at();
    Ok(if shutdown == 0 {
        (env.ledger().timestamp(), false)
    } else {
        (shutdown, true)
    })
}

pub(crate) fn trove_rate(env: &Env, trove: &Trove) -> Result<i128, Error> {
    match &trove.batch_manager {
        Some(manager) => Ok(storage::batch(env, manager)?.annual_interest_rate),
        None => Ok(trove.annual_interest_rate),
    }
}

pub(crate) fn latest_batch(
    env: &Env,
    manager: &soroban_sdk::Address,
) -> Result<LatestBatch, Error> {
    let batch = storage::batch(env, manager)?;
    let (end, shutdown) = accrual_end(env)?;
    // Post-shutdown final-unwind mutations may update the record timestamp
    // after the frozen accrual end. Interest remains zero rather than making
    // the record unreadable.
    let elapsed = match end.checked_sub(batch.last_debt_update_at) {
        Some(value) => value,
        None if shutdown => 0,
        None => return Err(Error::InvalidBatchState),
    };
    let accrued_interest = math(annual_interest_floor(
        env,
        batch.recorded_debt,
        batch.annual_interest_rate,
        elapsed,
    ))?;
    let accrued_management_fee = math(annual_interest_floor(
        env,
        batch.recorded_debt,
        batch.annual_management_fee,
        elapsed,
    ))?;
    let debt_without_redistribution = batch
        .recorded_debt
        .checked_add(accrued_interest)
        .and_then(|value| value.checked_add(accrued_management_fee))
        .ok_or(Error::ArithmeticOverflow)?;
    Ok(LatestBatch {
        batch: batch.clone(),
        debt_without_redistribution,
        accrued_interest,
        accrued_management_fee,
        weighted_recorded_debt: batch
            .recorded_debt
            .checked_mul(batch.annual_interest_rate)
            .ok_or(Error::ArithmeticOverflow)?,
        weighted_management_fee: batch
            .recorded_debt
            .checked_mul(batch.annual_management_fee)
            .ok_or(Error::ArithmeticOverflow)?,
    })
}

pub(crate) fn latest_trove(env: &Env, id: u32) -> Result<LatestTrove, Error> {
    let trove = storage::trove_without_ttl_extension(env, id)?;
    let collateral_delta = storage::collateral_per_stake(env)?
        .checked_sub(trove.reward_snapshot_collateral)
        .ok_or(Error::InvalidTroveState)?;
    let debt_delta = storage::debt_per_stake(env)?
        .checked_sub(trove.reward_snapshot_debt)
        .ok_or(Error::InvalidTroveState)?;
    let redistributed_collateral_gain = math(mul_div_floor(
        env,
        trove.stake,
        collateral_delta,
        RATE_SCALE,
    ))?;
    let redistributed_debt_gain = math(mul_div_floor(env, trove.stake, debt_delta, RATE_SCALE))?;

    let (recorded_debt, accrued_interest, accrued_batch_management_fee, weighted) =
        match &trove.batch_manager {
            Some(manager) => {
                let latest = latest_batch(env, manager)?;
                if latest.batch.total_debt_shares <= 0 {
                    return Err(Error::InvalidBatchState);
                }
                let recorded = math(mul_div_floor(
                    env,
                    latest.batch.recorded_debt,
                    trove.batch_debt_shares,
                    latest.batch.total_debt_shares,
                ))?;
                let interest = math(mul_div_floor(
                    env,
                    latest.accrued_interest,
                    trove.batch_debt_shares,
                    latest.batch.total_debt_shares,
                ))?;
                let fee = math(mul_div_floor(
                    env,
                    latest.accrued_management_fee,
                    trove.batch_debt_shares,
                    latest.batch.total_debt_shares,
                ))?;
                let weighted = recorded
                    .checked_mul(latest.batch.annual_interest_rate)
                    .ok_or(Error::ArithmeticOverflow)?;
                (recorded, interest, fee, weighted)
            }
            None => {
                let (end, shutdown) = accrual_end(env)?;
                // Post-shutdown final-unwind mutations may update the record
                // after the frozen accrual end; no interest accrues afterward.
                let elapsed = match end.checked_sub(trove.last_debt_update_at) {
                    Some(value) => value,
                    None if shutdown => 0,
                    None => return Err(Error::InvalidTroveState),
                };
                let interest = math(annual_interest_floor(
                    env,
                    trove.debt,
                    trove.annual_interest_rate,
                    elapsed,
                ))?;
                let weighted = trove
                    .debt
                    .checked_mul(trove.annual_interest_rate)
                    .ok_or(Error::ArithmeticOverflow)?;
                (trove.debt, interest, 0, weighted)
            }
        };
    let entire_debt = recorded_debt
        .checked_add(redistributed_debt_gain)
        .and_then(|value| value.checked_add(accrued_interest))
        .and_then(|value| value.checked_add(accrued_batch_management_fee))
        .ok_or(Error::ArithmeticOverflow)?;
    let entire_collateral = trove
        .collateral
        .checked_add(redistributed_collateral_gain)
        .ok_or(Error::ArithmeticOverflow)?;
    Ok(LatestTrove {
        trove,
        entire_collateral,
        entire_debt,
        redistributed_collateral_gain,
        redistributed_debt_gain,
        accrued_interest,
        accrued_batch_management_fee,
        weighted_recorded_debt: weighted,
    })
}

pub(crate) fn batch_with_settled_debt(latest: &LatestBatch, now: u64) -> Batch {
    Batch {
        manager: latest.batch.manager.clone(),
        recorded_debt: latest.debt_without_redistribution,
        collateral: latest.batch.collateral,
        annual_interest_rate: latest.batch.annual_interest_rate,
        annual_management_fee: latest.batch.annual_management_fee,
        total_debt_shares: latest.batch.total_debt_shares,
        last_debt_update_at: now,
        last_rate_change_at: latest.batch.last_rate_change_at,
    }
}
