use protocol_shared::{
    math::mul_div_floor,
    pools::DefaultPoolClient,
    troves::{Trove, RATE_SCALE},
};
use soroban_sdk::{Env, U256};

use crate::{error::Error, storage};

fn to_i128(value: &U256) -> Result<i128, Error> {
    let raw = value.to_u128().ok_or(Error::ArithmeticOverflow)?;
    i128::try_from(raw).map_err(|_| Error::ArithmeticOverflow)
}

fn quotient_with_carry(
    env: &Env,
    amount: i128,
    carry: i128,
    denominator: i128,
) -> Result<(i128, i128), Error> {
    if amount < 0 || carry < 0 || denominator <= 0 {
        return Err(Error::InvalidTroveState);
    }
    let numerator = U256::from_u128(env, amount as u128)
        .mul(&U256::from_u128(env, RATE_SCALE as u128))
        .add(&U256::from_u128(env, carry as u128));
    let divisor = U256::from_u128(env, denominator as u128);
    Ok((
        to_i128(&numerator.div(&divisor))?,
        to_i128(&numerator.rem_euclid(&divisor))?,
    ))
}

pub(crate) fn compute_stake(env: &Env, collateral: i128) -> Result<i128, Error> {
    let snapshot_collateral = storage::collateral_snapshot(env)?;
    if snapshot_collateral == 0 {
        return Ok(collateral);
    }
    let snapshot_stakes = storage::stakes_snapshot(env)?;
    if snapshot_stakes <= 0 {
        return Err(Error::InvalidTroveState);
    }
    mul_div_floor(env, collateral, snapshot_stakes, snapshot_collateral)
        .map_err(|_| Error::ArithmeticOverflow)
}

pub(crate) fn update_stake(env: &Env, trove: &mut Trove, collateral: i128) -> Result<(), Error> {
    let new_stake = compute_stake(env, collateral)?;
    let total = storage::total_stakes(env)?
        .checked_sub(trove.stake)
        .and_then(|value| value.checked_add(new_stake))
        .ok_or(Error::ArithmeticOverflow)?;
    if total < 0 {
        return Err(Error::InvalidTroveState);
    }
    trove.stake = new_stake;
    storage::set_total_stakes(env, total);
    Ok(())
}

pub(crate) fn remove_stake(env: &Env, trove: &Trove) -> Result<(), Error> {
    let total = storage::total_stakes(env)?
        .checked_sub(trove.stake)
        .ok_or(Error::ArithmeticOverflow)?;
    if total < 0 {
        return Err(Error::InvalidTroveState);
    }
    storage::set_total_stakes(env, total);
    Ok(())
}

pub(crate) fn apply_pending(
    env: &Env,
    collateral_gain: i128,
    debt_gain: i128,
) -> Result<(), Error> {
    let operator = env.current_contract_address();
    let default_pool = DefaultPoolClient::new(env, &storage::roles(env)?.default_pool);
    if debt_gain > 0 {
        default_pool.decrease_debt(&operator, &debt_gain);
    }
    if collateral_gain > 0 {
        default_pool.send_to_active_pool(&operator, &collateral_gain);
    }
    Ok(())
}

pub(crate) fn update_snapshots(env: &Env, trove: &mut Trove) -> Result<(), Error> {
    trove.reward_snapshot_collateral = storage::collateral_per_stake(env)?;
    trove.reward_snapshot_debt = storage::debt_per_stake(env)?;
    Ok(())
}

pub(crate) fn redistribute(env: &Env, debt: i128, collateral: i128) -> Result<(), Error> {
    if debt == 0 && collateral == 0 {
        return Ok(());
    }
    let stakes = storage::total_stakes(env)?;
    if stakes <= 0 {
        return Err(Error::CannotRedistribute);
    }
    let (coll_per_stake, coll_error) = quotient_with_carry(
        env,
        collateral,
        storage::last_collateral_error(env)?,
        stakes,
    )?;
    let (debt_per_stake, debt_error) =
        quotient_with_carry(env, debt, storage::last_debt_error(env)?, stakes)?;
    storage::set_collateral_per_stake(
        env,
        storage::collateral_per_stake(env)?
            .checked_add(coll_per_stake)
            .ok_or(Error::ArithmeticOverflow)?,
    );
    storage::set_debt_per_stake(
        env,
        storage::debt_per_stake(env)?
            .checked_add(debt_per_stake)
            .ok_or(Error::ArithmeticOverflow)?,
    );
    storage::set_last_collateral_error(env, coll_error);
    storage::set_last_debt_error(env, debt_error);

    let roles = storage::roles(env)?;
    let operator = env.current_contract_address();
    let default_pool = DefaultPoolClient::new(env, &roles.default_pool);
    if debt > 0 {
        default_pool.increase_debt(&operator, &debt);
    }
    if collateral > 0 {
        protocol_shared::pools::ActivePoolClient::new(env, &roles.active_pool)
            .send_to_default_pool(&operator, &collateral);
    }
    Ok(())
}
