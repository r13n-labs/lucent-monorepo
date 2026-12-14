use protocol_shared::{
    nft::TroveNftClient,
    pools::{ActivePoolClient, DefaultPoolClient},
    troves::{CloseTroveResult, LatestTrove, Trove, TroveChange, TroveStatus},
};
use soroban_sdk::{contractimpl, Address, Env};

use crate::{
    auth, batches, error::Error, events::TroveUpdated, mutations, ordering, rewards, storage, ttl,
    views, TroveManager, TroveManagerArgs, TroveManagerClient,
};

fn redeem_from_trove(
    env: &Env,
    latest: &LatestTrove,
    debt_lot: i128,
    collateral_lot: i128,
    minimum_debt: i128,
) -> Result<Trove, Error> {
    if debt_lot <= 0
        || collateral_lot < 0
        || debt_lot > latest.entire_debt
        || collateral_lot > latest.entire_collateral
        || minimum_debt < 0
    {
        return Err(Error::InvalidRedemption);
    }
    let mut trove = latest.trove.clone();
    let new_debt = latest
        .entire_debt
        .checked_sub(debt_lot)
        .ok_or(Error::ArithmeticOverflow)?;
    let new_collateral = latest
        .entire_collateral
        .checked_sub(collateral_lot)
        .ok_or(Error::ArithmeticOverflow)?;
    let mut change = TroveChange::zero();
    change.collateral_decrease = collateral_lot;
    change.debt_decrease = debt_lot;
    change.redist_collateral_gain = latest.redistributed_collateral_gain;
    change.redist_debt_gain = latest.redistributed_debt_gain;
    rewards::apply_pending(
        env,
        latest.redistributed_collateral_gain,
        latest.redistributed_debt_gain,
    )?;

    if let Some(manager) = &trove.batch_manager {
        let (latest_batch, mut batch) = batches::settled(env, manager)?;
        let (batch_debt, shares, trove_shares) =
            batches::replace_trove_debt(env, &latest_batch, trove.batch_debt_shares, new_debt)?;
        change.accrued_batch_management_fee = latest_batch.accrued_management_fee;
        change.old_weighted_recorded_debt = latest_batch.weighted_recorded_debt;
        change.old_weighted_batch_fee = latest_batch.weighted_management_fee;
        batch.recorded_debt = batch_debt;
        batch.total_debt_shares = shares;
        batch.collateral = batch
            .collateral
            .checked_add(latest.redistributed_collateral_gain)
            .and_then(|value| value.checked_sub(collateral_lot))
            .ok_or(Error::ArithmeticOverflow)?;
        change.new_weighted_recorded_debt = batch
            .recorded_debt
            .checked_mul(batch.annual_interest_rate)
            .ok_or(Error::ArithmeticOverflow)?;
        change.new_weighted_batch_fee = batch
            .recorded_debt
            .checked_mul(batch.annual_management_fee)
            .ok_or(Error::ArithmeticOverflow)?;
        trove.batch_debt_shares = trove_shares;
        storage::set_batch(env, &batch);
    } else {
        change.old_weighted_recorded_debt = trove
            .debt
            .checked_mul(trove.annual_interest_rate)
            .ok_or(Error::ArithmeticOverflow)?;
        change.new_weighted_recorded_debt = new_debt
            .checked_mul(trove.annual_interest_rate)
            .ok_or(Error::ArithmeticOverflow)?;
        trove.debt = new_debt;
        trove.last_debt_update_at = env.ledger().timestamp();
    }

    trove.collateral = new_collateral;
    trove.updated_at = env.ledger().timestamp();
    if (new_debt == 0 || new_debt < minimum_debt) && trove.status == TroveStatus::Active {
        ordering::remove(env, trove.id)?;
        trove.status = TroveStatus::Zombie;
    }
    if trove.status == TroveStatus::Zombie {
        if new_debt > 0 {
            storage::set_last_zombie_trove(env, Some(trove.id));
        } else if storage::last_zombie_trove(env)? == Some(trove.id) {
            storage::set_last_zombie_trove(env, None);
        }
    }
    if new_collateral == 0 {
        rewards::remove_stake(env, &trove)?;
        trove.stake = 0;
    } else {
        // A fully redeemed trove remains a collateral-bearing zombie and
        // must retain its stake until its owner closes it. This keeps future
        // redistribution allocation aligned with Ebisu/Liquity.
        rewards::update_stake(env, &mut trove, new_collateral)?;
    }
    rewards::update_snapshots(env, &mut trove)?;
    storage::set_trove(env, &trove);
    TroveNftClient::new(env, &storage::roles(env)?.trove_nft).extend_token_ttl(&trove.id);
    mutations::account(env, &change, trove.batch_manager.clone())?;
    TroveUpdated {
        trove_id: trove.id,
        trove: trove.clone(),
    }
    .publish(env);
    Ok(trove)
}

#[contractimpl]
impl TroveManager {
    /// Close one trove after BranchManager has evaluated its liquidation
    /// eligibility and split. This mutates only trove and debt state.
    pub fn close_trove_for_liquidation(
        env: Env,
        operator: Address,
        trove_id: u32,
    ) -> Result<CloseTroveResult, Error> {
        auth::require_branch_manager(&env, &operator)?;
        let latest = views::latest_trove(&env, trove_id)?;
        if !matches!(
            latest.trove.status,
            TroveStatus::Active | TroveStatus::Zombie
        ) {
            return Err(Error::TroveNotActive);
        }
        // Liquidation must never empty a branch, including after shutdown.
        // This matches Ebisu's OnlyOneTroveLeft invariant.
        if storage::active_count(&env)? == 1 {
            return Err(Error::OnlyOneTroveLeft);
        }
        let roles = storage::roles(&env)?;
        let nft = TroveNftClient::new(&env, &roles.trove_nft);
        let result = CloseTroveResult {
            owner: nft.owner_of(&trove_id),
            collateral: latest.entire_collateral,
            debt: latest.entire_debt,
        };
        let manager = latest.trove.batch_manager.clone();
        let change = mutations::close_state(&env, &latest, TroveStatus::ClosedByLiquidation)?;
        nft.burn(&env.current_contract_address(), &trove_id);
        mutations::account(&env, &change, manager)?;
        ttl::extend_instance(&env);
        Ok(result)
    }

    pub fn redistribute(
        env: Env,
        operator: Address,
        debt: i128,
        collateral: i128,
    ) -> Result<(), Error> {
        auth::require_branch_manager(&env, &operator)?;
        if debt < 0 || collateral < 0 || (debt == 0 && collateral == 0) {
            return Err(Error::InvalidAmount);
        }
        rewards::redistribute(&env, debt, collateral)?;
        ttl::extend_instance(&env);
        Ok(())
    }

    pub fn snapshot_after_liquidation(env: Env, operator: Address) -> Result<(), Error> {
        auth::require_branch_manager(&env, &operator)?;
        storage::set_stakes_snapshot(&env, storage::total_stakes(&env)?);
        let roles = storage::roles(&env)?;
        // The stake denominator represents all collateral backing the
        // surviving troves. Redistribution has already moved its portion
        // into DefaultPool by this point, so excluding it would inflate every
        // stake created or refreshed after a liquidation.
        let collateral_snapshot = ActivePoolClient::new(&env, &roles.active_pool)
            .accounted_collateral()
            .checked_add(DefaultPoolClient::new(&env, &roles.default_pool).accounted_collateral())
            .ok_or(Error::ArithmeticOverflow)?;
        storage::set_collateral_snapshot(&env, collateral_snapshot);
        ttl::extend_instance(&env);
        Ok(())
    }

    pub fn redeem_trove(
        env: Env,
        operator: Address,
        trove_id: u32,
        debt_lot: i128,
        collateral_lot: i128,
        minimum_debt: i128,
    ) -> Result<Trove, Error> {
        auth::require_branch_manager(&env, &operator)?;
        let latest = views::latest_trove(&env, trove_id)?;
        if !matches!(
            latest.trove.status,
            TroveStatus::Active | TroveStatus::Zombie
        ) {
            return Err(Error::TroveNotActive);
        }
        let trove = redeem_from_trove(&env, &latest, debt_lot, collateral_lot, minimum_debt)?;
        ttl::extend_instance(&env);
        Ok(trove)
    }
}
