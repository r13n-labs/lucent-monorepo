use protocol_shared::{
    math::mul_div_floor,
    pools::ActivePoolClient,
    troves::{
        Batch, BatchFeePayout, LatestBatch, OrderingHint, TroveChange, TroveStatus,
        MAX_ANNUAL_INTEREST_RATE, RATE_SCALE,
    },
};
use soroban_sdk::{contractimpl, Address, Env, Vec};

use crate::{
    auth,
    constants::{MAX_BATCH_DEBT_PER_SHARE, MAX_BATCH_TROVES},
    error::Error,
    events::TroveUpdated,
    ordering, rewards, storage, ttl, views, TroveManager, TroveManagerArgs, TroveManagerClient,
};

pub(crate) fn add_member(env: &Env, manager: &Address, id: u32) -> Result<(), Error> {
    let mut members = storage::batch_members(env, manager);
    if members.len() >= MAX_BATCH_TROVES {
        return Err(Error::BatchTroveLimit);
    }
    if members.iter().any(|member| member == id) {
        return Err(Error::InvalidBatchState);
    }
    members.push_back(id);
    storage::set_batch_members(env, manager, &members);
    Ok(())
}

pub(crate) fn remove_member(env: &Env, manager: &Address, id: u32) -> Result<(), Error> {
    let members = storage::batch_members(env, manager);
    let mut updated = soroban_sdk::Vec::new(env);
    let mut found = false;
    for member in members.iter() {
        if member == id {
            found = true;
        } else {
            updated.push_back(member);
        }
    }
    if !found {
        return Err(Error::InvalidBatchState);
    }
    storage::set_batch_members(env, manager, &updated);
    Ok(())
}

pub(crate) fn new_shares(
    env: &Env,
    debt: i128,
    batch_debt: i128,
    batch_shares: i128,
    enforce_ratio: bool,
) -> Result<i128, Error> {
    if debt <= 0 {
        return Err(Error::InvalidBatchState);
    }
    if batch_debt == 0 || batch_shares == 0 {
        return Ok(debt);
    }
    if enforce_ratio
        && batch_debt
            > batch_shares
                .checked_mul(MAX_BATCH_DEBT_PER_SHARE)
                .ok_or(Error::ArithmeticOverflow)?
    {
        return Err(Error::BatchShareRatioTooHigh);
    }
    let shares = mul_div_floor(env, debt, batch_shares, batch_debt)
        .map_err(|_| Error::ArithmeticOverflow)?;
    Ok(shares.max(1))
}

pub(crate) fn replace_trove_debt(
    env: &Env,
    latest: &LatestBatch,
    old_shares: i128,
    new_trove_debt: i128,
) -> Result<(i128, i128, i128), Error> {
    let total_shares = latest.batch.total_debt_shares;
    if old_shares <= 0 || total_shares < old_shares || total_shares <= 0 {
        return Err(Error::InvalidBatchState);
    }
    let old_trove_debt = mul_div_floor(
        env,
        latest.debt_without_redistribution,
        old_shares,
        total_shares,
    )
    .map_err(|_| Error::ArithmeticOverflow)?;
    let remaining_debt = latest
        .debt_without_redistribution
        .checked_sub(old_trove_debt)
        .ok_or(Error::ArithmeticOverflow)?;
    let remaining_shares = total_shares
        .checked_sub(old_shares)
        .ok_or(Error::ArithmeticOverflow)?;
    let replacement_shares = if new_trove_debt == 0 {
        0
    } else {
        new_shares(
            env,
            new_trove_debt,
            remaining_debt,
            remaining_shares,
            new_trove_debt > old_trove_debt,
        )?
    };
    let new_batch_debt = remaining_debt
        .checked_add(new_trove_debt)
        .ok_or(Error::ArithmeticOverflow)?;
    let new_total_shares = remaining_shares
        .checked_add(replacement_shares)
        .ok_or(Error::ArithmeticOverflow)?;
    Ok((new_batch_debt, new_total_shares, replacement_shares))
}

pub(crate) fn settled(env: &Env, manager: &Address) -> Result<(LatestBatch, Batch), Error> {
    let latest = views::latest_batch(env, manager)?;
    let batch = views::batch_with_settled_debt(&latest, env.ledger().timestamp());
    Ok((latest, batch))
}

pub(crate) fn can_kick(latest: &LatestBatch) -> Result<bool, Error> {
    if latest.debt_without_redistribution < 0 || latest.batch.total_debt_shares < 0 {
        return Err(Error::InvalidBatchState);
    }
    let maximum_debt = latest
        .batch
        .total_debt_shares
        .checked_mul(MAX_BATCH_DEBT_PER_SHARE)
        .ok_or(Error::ArithmeticOverflow)?;
    Ok(latest.debt_without_redistribution > maximum_debt)
}

fn account(env: &Env, change: &TroveChange, manager: Option<Address>) -> Result<(), Error> {
    ActivePoolClient::new(env, &storage::roles(env)?.active_pool).account_for_trove_change(
        &env.current_contract_address(),
        change,
        &manager,
    );
    Ok(())
}

fn weighted(debt: i128, rate: i128) -> Result<i128, Error> {
    debt.checked_mul(rate).ok_or(Error::ArithmeticOverflow)
}

fn valid_rate(rate: i128) -> bool {
    (0..=MAX_ANNUAL_INTEREST_RATE).contains(&rate)
}

#[contractimpl]
impl TroveManager {
    pub fn register_batch(
        env: Env,
        operator: Address,
        manager: Address,
        annual_rate: i128,
        annual_fee: i128,
    ) -> Result<(), Error> {
        auth::require_borrower_operations(&env, &operator)?;
        if storage::has_batch(&env, &manager) {
            return Err(Error::BatchAlreadyExists);
        }
        if !valid_rate(annual_rate) || !(0..=RATE_SCALE).contains(&annual_fee) {
            return Err(Error::InvalidInterestRate);
        }
        storage::set_batch(
            &env,
            &Batch {
                manager,
                recorded_debt: 0,
                collateral: 0,
                annual_interest_rate: annual_rate,
                annual_management_fee: annual_fee,
                total_debt_shares: 0,
                last_debt_update_at: env.ledger().timestamp(),
                last_rate_change_at: env.ledger().timestamp(),
            },
        );
        ttl::extend_instance(&env);
        Ok(())
    }

    pub fn set_batch_parameters(
        env: Env,
        operator: Address,
        manager: Address,
        annual_rate: i128,
        annual_fee: i128,
        upfront_fee: i128,
        ordering_hints: Vec<OrderingHint>,
    ) -> Result<Batch, Error> {
        auth::require_borrower_operations(&env, &operator)?;
        if !valid_rate(annual_rate) || !(0..=RATE_SCALE).contains(&annual_fee) || upfront_fee < 0 {
            return Err(Error::InvalidInterestRate);
        }
        let members = storage::batch_members(&env, &manager);
        if members.len() != ordering_hints.len() {
            return Err(Error::InvalidOrderingHint);
        }
        let (latest, mut batch) = settled(&env, &manager)?;
        let mut change = TroveChange::zero();
        change.accrued_batch_management_fee = latest.accrued_management_fee;
        change.upfront_fee = upfront_fee;
        change.old_weighted_recorded_debt = latest.weighted_recorded_debt;
        change.old_weighted_batch_fee = latest.weighted_management_fee;
        let rate_changed = annual_rate != latest.batch.annual_interest_rate;
        batch.annual_interest_rate = annual_rate;
        batch.annual_management_fee = annual_fee;
        batch.recorded_debt = batch
            .recorded_debt
            .checked_add(upfront_fee)
            .ok_or(Error::ArithmeticOverflow)?;
        if rate_changed {
            batch.last_rate_change_at = env.ledger().timestamp();
        }
        change.new_weighted_recorded_debt = weighted(batch.recorded_debt, annual_rate)?;
        change.new_weighted_batch_fee = weighted(batch.recorded_debt, annual_fee)?;

        for id in members.iter() {
            let trove = storage::trove_without_ttl_extension(&env, id)?;
            if trove.status == TroveStatus::Active {
                ordering::remove(&env, id)?;
            }
        }
        storage::set_batch(&env, &batch);
        for (index, id) in members.iter().enumerate() {
            let trove = storage::trove_without_ttl_extension(&env, id)?;
            if trove.status == TroveStatus::Active {
                let index = u32::try_from(index).map_err(|_| Error::ArithmeticOverflow)?;
                let hint = ordering_hints
                    .get(index)
                    .ok_or(Error::InvalidOrderingHint)?;
                ordering::insert(&env, id, &hint)?;
            }
        }
        account(&env, &change, Some(manager))?;
        ttl::extend_instance(&env);
        Ok(batch)
    }

    pub fn switch_batch(
        env: Env,
        operator: Address,
        trove_id: u32,
        new_manager: Option<Address>,
        individual_rate: i128,
        upfront_fee: i128,
        ordering_hint: OrderingHint,
    ) -> Result<protocol_shared::troves::Trove, Error> {
        auth::require_borrower_operations(&env, &operator)?;
        if upfront_fee < 0 || !valid_rate(individual_rate) {
            return Err(Error::InvalidAmount);
        }
        let latest_trove = views::latest_trove(&env, trove_id)?;
        let mut trove = latest_trove.trove.clone();
        let is_active = trove.status == TroveStatus::Active;
        if !matches!(trove.status, TroveStatus::Active | TroveStatus::Zombie)
            || trove.batch_manager == new_manager
        {
            return Err(Error::InvalidTroveState);
        }
        if is_active {
            ordering::remove(&env, trove_id)?;
        }
        rewards::apply_pending(
            &env,
            latest_trove.redistributed_collateral_gain,
            latest_trove.redistributed_debt_gain,
        )?;
        let target_debt = latest_trove
            .entire_debt
            .checked_add(upfront_fee)
            .ok_or(Error::ArithmeticOverflow)?;

        let mut change = TroveChange::zero();
        change.upfront_fee = upfront_fee;
        change.redist_debt_gain = latest_trove.redistributed_debt_gain;
        let mut fee_payouts = Vec::new(&env);

        if let Some(old_manager) = &trove.batch_manager {
            let (old_latest, mut old_batch) = settled(&env, old_manager)?;
            let (debt, shares, _) =
                replace_trove_debt(&env, &old_latest, trove.batch_debt_shares, 0)?;
            old_batch.recorded_debt = debt;
            old_batch.total_debt_shares = shares;
            old_batch.collateral = old_batch
                .collateral
                .checked_sub(trove.collateral)
                .ok_or(Error::ArithmeticOverflow)?;
            change.accrued_batch_management_fee = old_latest.accrued_management_fee;
            change.old_weighted_recorded_debt = old_latest.weighted_recorded_debt;
            change.new_weighted_recorded_debt =
                weighted(old_batch.recorded_debt, old_batch.annual_interest_rate)?;
            change.old_weighted_batch_fee = old_latest.weighted_management_fee;
            change.new_weighted_batch_fee =
                weighted(old_batch.recorded_debt, old_batch.annual_management_fee)?;
            storage::set_batch(&env, &old_batch);
            remove_member(&env, old_manager, trove_id)?;
            if old_latest.accrued_management_fee > 0 {
                fee_payouts.push_back(BatchFeePayout {
                    manager: old_manager.clone(),
                    amount: old_latest.accrued_management_fee,
                });
            }
        }

        if trove.batch_manager.is_none() {
            change.old_weighted_recorded_debt = weighted(trove.debt, trove.annual_interest_rate)?;
        }

        match &new_manager {
            Some(manager) => {
                let (new_latest, mut batch) = settled(&env, manager)?;
                let shares = new_shares(
                    &env,
                    target_debt,
                    new_latest.debt_without_redistribution,
                    batch.total_debt_shares,
                    true,
                )?;
                change.accrued_batch_management_fee = change
                    .accrued_batch_management_fee
                    .checked_add(new_latest.accrued_management_fee)
                    .ok_or(Error::ArithmeticOverflow)?;
                change.old_weighted_recorded_debt = change
                    .old_weighted_recorded_debt
                    .checked_add(new_latest.weighted_recorded_debt)
                    .ok_or(Error::ArithmeticOverflow)?;
                change.old_weighted_batch_fee = change
                    .old_weighted_batch_fee
                    .checked_add(new_latest.weighted_management_fee)
                    .ok_or(Error::ArithmeticOverflow)?;
                batch.recorded_debt = batch
                    .recorded_debt
                    .checked_add(target_debt)
                    .ok_or(Error::ArithmeticOverflow)?;
                batch.collateral = batch
                    .collateral
                    .checked_add(latest_trove.entire_collateral)
                    .ok_or(Error::ArithmeticOverflow)?;
                batch.total_debt_shares = batch
                    .total_debt_shares
                    .checked_add(shares)
                    .ok_or(Error::ArithmeticOverflow)?;
                change.new_weighted_recorded_debt = change
                    .new_weighted_recorded_debt
                    .checked_add(weighted(batch.recorded_debt, batch.annual_interest_rate)?)
                    .ok_or(Error::ArithmeticOverflow)?;
                change.new_weighted_batch_fee = change
                    .new_weighted_batch_fee
                    .checked_add(weighted(batch.recorded_debt, batch.annual_management_fee)?)
                    .ok_or(Error::ArithmeticOverflow)?;
                trove.debt = 0;
                trove.annual_interest_rate = 0;
                trove.batch_debt_shares = shares;
                storage::set_batch(&env, &batch);
                add_member(&env, manager, trove_id)?;
                if new_latest.accrued_management_fee > 0 {
                    fee_payouts.push_back(BatchFeePayout {
                        manager: manager.clone(),
                        amount: new_latest.accrued_management_fee,
                    });
                }
            }
            None => {
                trove.debt = target_debt;
                trove.annual_interest_rate = individual_rate;
                trove.batch_debt_shares = 0;
                trove.last_debt_update_at = env.ledger().timestamp();
                change.new_weighted_recorded_debt = change
                    .new_weighted_recorded_debt
                    .checked_add(weighted(target_debt, individual_rate)?)
                    .ok_or(Error::ArithmeticOverflow)?;
            }
        }

        ActivePoolClient::new(&env, &storage::roles(&env)?.active_pool).account_for_batch_change(
            &env.current_contract_address(),
            &change,
            &fee_payouts,
        );

        trove.collateral = latest_trove.entire_collateral;
        trove.batch_manager = new_manager;
        trove.last_rate_change_at = env.ledger().timestamp();
        trove.updated_at = env.ledger().timestamp();
        rewards::update_stake(&env, &mut trove, latest_trove.entire_collateral)?;
        rewards::update_snapshots(&env, &mut trove)?;
        storage::set_trove(&env, &trove);
        protocol_shared::nft::TroveNftClient::new(&env, &storage::roles(&env)?.trove_nft)
            .extend_token_ttl(&trove_id);
        if is_active {
            ordering::insert(&env, trove_id, &ordering_hint)?;
        }
        TroveUpdated {
            trove_id,
            trove: trove.clone(),
        }
        .publish(&env);
        ttl::extend_instance(&env);
        Ok(trove)
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::testutils::Address as _;

    #[test]
    fn debt_share_ratio_guard_only_blocks_debt_additions() {
        let env = Env::default();
        let debt = MAX_BATCH_DEBT_PER_SHARE + 1;
        assert_eq!(
            new_shares(&env, 10, debt, 1, true),
            Err(Error::BatchShareRatioTooHigh)
        );
        assert_eq!(new_shares(&env, 10, debt, 1, false), Ok(1));
    }

    #[test]
    fn kick_requires_debt_to_exceed_the_maximum_share_ratio() {
        let env = Env::default();
        let manager = Address::generate(&env);
        let mut latest = LatestBatch {
            batch: Batch {
                manager,
                recorded_debt: MAX_BATCH_DEBT_PER_SHARE,
                collateral: 0,
                annual_interest_rate: 0,
                annual_management_fee: 0,
                total_debt_shares: 1,
                last_debt_update_at: 0,
                last_rate_change_at: 0,
            },
            debt_without_redistribution: MAX_BATCH_DEBT_PER_SHARE,
            accrued_interest: 0,
            accrued_management_fee: 0,
            weighted_recorded_debt: 0,
            weighted_management_fee: 0,
        };
        assert_eq!(can_kick(&latest), Ok(false));

        latest.debt_without_redistribution = MAX_BATCH_DEBT_PER_SHARE + 1;
        assert_eq!(can_kick(&latest), Ok(true));
    }
}
