use protocol_shared::{
    nft::TroveNftClient,
    pools::ActivePoolClient,
    troves::{
        AdjustTroveRequest, CloseTroveResult, OpenTroveRequest, Trove, TroveChange, TroveStatus,
        MAX_ANNUAL_INTEREST_RATE,
    },
};
use soroban_sdk::{contractimpl, Address, Env};

use crate::{
    auth, batches, error::Error, events::TroveUpdated, ordering, rewards, storage, ttl, views,
    TroveManager, TroveManagerArgs, TroveManagerClient,
};

fn add(left: i128, right: i128) -> Result<i128, Error> {
    left.checked_add(right).ok_or(Error::ArithmeticOverflow)
}

fn sub_nonnegative(left: i128, right: i128) -> Result<i128, Error> {
    let value = left.checked_sub(right).ok_or(Error::ArithmeticOverflow)?;
    if value < 0 {
        Err(Error::InvalidTroveState)
    } else {
        Ok(value)
    }
}

fn require_rate(rate: i128) -> Result<(), Error> {
    if !(0..=MAX_ANNUAL_INTEREST_RATE).contains(&rate) {
        Err(Error::InvalidInterestRate)
    } else {
        Ok(())
    }
}

fn require_open(trove: &Trove) -> Result<(), Error> {
    if matches!(trove.status, TroveStatus::Active | TroveStatus::Zombie) {
        Ok(())
    } else {
        Err(Error::TroveNotActive)
    }
}

pub(crate) fn account(
    env: &Env,
    change: &TroveChange,
    manager: Option<Address>,
) -> Result<(), Error> {
    let roles = storage::roles(env)?;
    ActivePoolClient::new(env, &roles.active_pool).account_for_trove_change(
        &env.current_contract_address(),
        change,
        &manager,
    );
    Ok(())
}

pub(crate) fn close_state(
    env: &Env,
    latest: &protocol_shared::troves::LatestTrove,
    status: TroveStatus,
) -> Result<TroveChange, Error> {
    let mut trove = latest.trove.clone();
    require_open(&trove)?;
    if trove.status == TroveStatus::Active {
        ordering::remove(env, trove.id)?;
    } else if storage::last_zombie_trove(env)? == Some(trove.id) {
        storage::set_last_zombie_trove(env, None);
    }
    let mut change = TroveChange::zero();
    change.collateral_decrease = latest.entire_collateral;
    change.debt_decrease = latest.entire_debt;
    change.redist_collateral_gain = latest.redistributed_collateral_gain;
    change.redist_debt_gain = latest.redistributed_debt_gain;

    if let Some(manager) = &trove.batch_manager {
        let (latest_batch, mut batch) = batches::settled(env, manager)?;
        let (new_debt, new_shares, _) =
            batches::replace_trove_debt(env, &latest_batch, trove.batch_debt_shares, 0)?;
        batch.recorded_debt = new_debt;
        batch.total_debt_shares = new_shares;
        batch.collateral = sub_nonnegative(
            add(batch.collateral, latest.redistributed_collateral_gain)?,
            latest.entire_collateral,
        )?;
        change.accrued_batch_management_fee = latest_batch.accrued_management_fee;
        change.old_weighted_recorded_debt = latest_batch.weighted_recorded_debt;
        change.new_weighted_recorded_debt = batch
            .recorded_debt
            .checked_mul(batch.annual_interest_rate)
            .ok_or(Error::ArithmeticOverflow)?;
        change.old_weighted_batch_fee = latest_batch.weighted_management_fee;
        change.new_weighted_batch_fee = batch
            .recorded_debt
            .checked_mul(batch.annual_management_fee)
            .ok_or(Error::ArithmeticOverflow)?;
        storage::set_batch(env, &batch);
        batches::remove_member(env, manager, trove.id)?;
    } else {
        change.old_weighted_recorded_debt = trove
            .debt
            .checked_mul(trove.annual_interest_rate)
            .ok_or(Error::ArithmeticOverflow)?;
    }

    rewards::apply_pending(
        env,
        latest.redistributed_collateral_gain,
        latest.redistributed_debt_gain,
    )?;
    rewards::remove_stake(env, &trove)?;
    trove.collateral = 0;
    trove.debt = 0;
    trove.stake = 0;
    trove.batch_debt_shares = 0;
    trove.status = status;
    trove.updated_at = env.ledger().timestamp();
    storage::set_trove(env, &trove);
    storage::set_active_count(
        env,
        storage::active_count(env)?
            .checked_sub(1)
            .ok_or(Error::ArithmeticOverflow)?,
    );
    TroveUpdated {
        trove_id: trove.id,
        trove,
    }
    .publish(env);
    Ok(change)
}

#[contractimpl]
impl TroveManager {
    pub fn open_trove(
        env: Env,
        operator: Address,
        request: OpenTroveRequest,
    ) -> Result<Trove, Error> {
        auth::require_borrower_operations(&env, &operator)?;
        if request.collateral_amount <= 0 || request.borrowed_amount <= 0 || request.upfront_fee < 0
        {
            return Err(Error::InvalidAmount);
        }
        require_rate(request.annual_interest_rate)?;
        let debt = add(request.borrowed_amount, request.upfront_fee)?;
        let id = storage::next_trove_id(&env)?;
        let now = env.ledger().timestamp();
        let mut trove = Trove {
            id,
            collateral: request.collateral_amount,
            debt,
            stake: 0,
            status: TroveStatus::Active,
            created_at: now,
            updated_at: now,
            last_debt_update_at: now,
            last_rate_change_at: now,
            annual_interest_rate: request.annual_interest_rate,
            batch_manager: request.batch_manager.clone(),
            batch_debt_shares: 0,
            reward_snapshot_collateral: storage::collateral_per_stake(&env)?,
            reward_snapshot_debt: storage::debt_per_stake(&env)?,
        };
        rewards::update_stake(&env, &mut trove, request.collateral_amount)?;

        let mut change = TroveChange::zero();
        change.collateral_increase = request.collateral_amount;
        change.debt_increase = request.borrowed_amount;
        change.upfront_fee = request.upfront_fee;

        if let Some(manager) = &request.batch_manager {
            let (latest_batch, mut batch) = batches::settled(&env, manager)?;
            let shares = batches::new_shares(
                &env,
                debt,
                latest_batch.debt_without_redistribution,
                batch.total_debt_shares,
                true,
            )?;
            change.accrued_batch_management_fee = latest_batch.accrued_management_fee;
            change.old_weighted_recorded_debt = latest_batch.weighted_recorded_debt;
            change.old_weighted_batch_fee = latest_batch.weighted_management_fee;
            batch.recorded_debt = add(batch.recorded_debt, debt)?;
            batch.collateral = add(batch.collateral, request.collateral_amount)?;
            batch.total_debt_shares = add(batch.total_debt_shares, shares)?;
            change.new_weighted_recorded_debt = batch
                .recorded_debt
                .checked_mul(batch.annual_interest_rate)
                .ok_or(Error::ArithmeticOverflow)?;
            change.new_weighted_batch_fee = batch
                .recorded_debt
                .checked_mul(batch.annual_management_fee)
                .ok_or(Error::ArithmeticOverflow)?;
            trove.debt = 0;
            trove.annual_interest_rate = 0;
            trove.batch_debt_shares = shares;
            storage::set_batch(&env, &batch);
            batches::add_member(&env, manager, id)?;
        } else {
            change.new_weighted_recorded_debt = debt
                .checked_mul(request.annual_interest_rate)
                .ok_or(Error::ArithmeticOverflow)?;
        }

        storage::set_trove(&env, &trove);
        TroveNftClient::new(&env, &storage::roles(&env)?.trove_nft).mint(
            &env.current_contract_address(),
            &request.owner,
            &id,
        );
        ordering::insert(&env, id, &request.ordering_hint)?;
        storage::set_next_trove_id(&env, id.checked_add(1).ok_or(Error::ArithmeticOverflow)?);
        storage::set_active_count(
            &env,
            storage::active_count(&env)?
                .checked_add(1)
                .ok_or(Error::ArithmeticOverflow)?,
        );
        account(&env, &change, request.batch_manager)?;
        TroveUpdated {
            trove_id: id,
            trove: trove.clone(),
        }
        .publish(&env);
        ttl::extend_instance(&env);
        Ok(trove)
    }

    pub fn adjust_trove(
        env: Env,
        operator: Address,
        request: AdjustTroveRequest,
    ) -> Result<Trove, Error> {
        auth::require_borrower_operations(&env, &operator)?;
        let adjustment = &request.adjustment;
        if [
            adjustment.collateral_deposit,
            adjustment.collateral_withdrawal,
            adjustment.debt_increase,
            adjustment.debt_repayment,
            request.upfront_fee,
        ]
        .iter()
        .any(|value| *value < 0)
            || (adjustment.collateral_deposit > 0 && adjustment.collateral_withdrawal > 0)
            || (adjustment.debt_increase > 0 && adjustment.debt_repayment > 0)
        {
            return Err(Error::InvalidAmount);
        }
        let latest = views::latest_trove(&env, request.trove_id)?;
        let mut trove = latest.trove.clone();
        require_open(&trove)?;
        let was_zombie = trove.status == TroveStatus::Zombie;
        let new_collateral = sub_nonnegative(
            add(latest.entire_collateral, adjustment.collateral_deposit)?,
            adjustment.collateral_withdrawal,
        )?;
        let new_debt = sub_nonnegative(
            add(
                add(latest.entire_debt, adjustment.debt_increase)?,
                request.upfront_fee,
            )?,
            adjustment.debt_repayment,
        )?;
        if new_collateral <= 0 || new_debt <= 0 {
            return Err(Error::InvalidTroveState);
        }

        let mut change = TroveChange::zero();
        change.collateral_increase = adjustment.collateral_deposit;
        change.collateral_decrease = adjustment.collateral_withdrawal;
        change.debt_increase = adjustment.debt_increase;
        change.debt_decrease = adjustment.debt_repayment;
        change.upfront_fee = request.upfront_fee;
        change.redist_collateral_gain = latest.redistributed_collateral_gain;
        change.redist_debt_gain = latest.redistributed_debt_gain;

        rewards::apply_pending(
            &env,
            latest.redistributed_collateral_gain,
            latest.redistributed_debt_gain,
        )?;
        if let Some(manager) = &trove.batch_manager {
            if request.new_annual_rate.is_some() {
                return Err(Error::InvalidInterestRate);
            }
            let (latest_batch, mut batch) = batches::settled(&env, manager)?;
            let (batch_debt, shares, trove_shares) = batches::replace_trove_debt(
                &env,
                &latest_batch,
                trove.batch_debt_shares,
                new_debt,
            )?;
            change.accrued_batch_management_fee = latest_batch.accrued_management_fee;
            change.old_weighted_recorded_debt = latest_batch.weighted_recorded_debt;
            change.old_weighted_batch_fee = latest_batch.weighted_management_fee;
            batch.recorded_debt = batch_debt;
            batch.total_debt_shares = shares;
            batch.collateral = sub_nonnegative(
                add(
                    add(batch.collateral, latest.redistributed_collateral_gain)?,
                    adjustment.collateral_deposit,
                )?,
                adjustment.collateral_withdrawal,
            )?;
            change.new_weighted_recorded_debt = batch
                .recorded_debt
                .checked_mul(batch.annual_interest_rate)
                .ok_or(Error::ArithmeticOverflow)?;
            change.new_weighted_batch_fee = batch
                .recorded_debt
                .checked_mul(batch.annual_management_fee)
                .ok_or(Error::ArithmeticOverflow)?;
            trove.batch_debt_shares = trove_shares;
            storage::set_batch(&env, &batch);
        } else {
            let new_rate = request
                .new_annual_rate
                .unwrap_or(trove.annual_interest_rate);
            require_rate(new_rate)?;
            change.old_weighted_recorded_debt = trove
                .debt
                .checked_mul(trove.annual_interest_rate)
                .ok_or(Error::ArithmeticOverflow)?;
            change.new_weighted_recorded_debt = new_debt
                .checked_mul(new_rate)
                .ok_or(Error::ArithmeticOverflow)?;
            if new_rate != trove.annual_interest_rate {
                trove.last_rate_change_at = env.ledger().timestamp();
            }
            trove.debt = new_debt;
            trove.annual_interest_rate = new_rate;
            trove.last_debt_update_at = env.ledger().timestamp();
        }

        trove.collateral = new_collateral;
        trove.updated_at = env.ledger().timestamp();
        trove.status = TroveStatus::Active;
        rewards::update_stake(&env, &mut trove, new_collateral)?;
        rewards::update_snapshots(&env, &mut trove)?;
        storage::set_trove(&env, &trove);
        if was_zombie {
            ordering::insert(&env, trove.id, &request.ordering_hint)?;
            if storage::last_zombie_trove(&env)? == Some(trove.id) {
                storage::set_last_zombie_trove(&env, None);
            }
        } else if request.new_annual_rate.is_some_and(|rate| {
            trove.batch_manager.is_none() && rate != latest.trove.annual_interest_rate
        }) {
            ordering::reinsert(&env, trove.id, &request.ordering_hint)?;
        }
        account(&env, &change, trove.batch_manager.clone())?;
        TroveUpdated {
            trove_id: trove.id,
            trove: trove.clone(),
        }
        .publish(&env);
        ttl::extend_instance(&env);
        Ok(trove)
    }

    pub fn close_trove(
        env: Env,
        operator: Address,
        trove_id: u32,
    ) -> Result<CloseTroveResult, Error> {
        auth::require_borrower_operations(&env, &operator)?;
        let latest = views::latest_trove(&env, trove_id)?;
        require_open(&latest.trove)?;
        if storage::active_count(&env)? == 1 {
            let active_pool = storage::roles(&env)?.active_pool;
            if ActivePoolClient::new(&env, &active_pool).shutdown_at() == 0 {
                return Err(Error::OnlyOneTroveLeft);
            }
        }
        let roles = storage::roles(&env)?;
        let nft = TroveNftClient::new(&env, &roles.trove_nft);
        let result = CloseTroveResult {
            owner: nft.owner_of(&trove_id),
            collateral: latest.entire_collateral,
            debt: latest.entire_debt,
        };
        let manager = latest.trove.batch_manager.clone();
        let change = close_state(&env, &latest, TroveStatus::ClosedByOwner)?;
        nft.burn(&env.current_contract_address(), &trove_id);
        account(&env, &change, manager)?;
        ttl::extend_instance(&env);
        Ok(result)
    }
}
