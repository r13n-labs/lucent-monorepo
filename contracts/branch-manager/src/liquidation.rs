use protocol_shared::{
    branch::StabilityPoolClient,
    math::{collateral_ratio, mul_div_floor},
    pools::{ActivePoolClient, CollSurplusPoolClient},
    troves::{
        BorrowerOperationsClient, LiquidationTotals, RiskParameters, TroveManagerClient,
        TroveStatus, RATE_SCALE,
    },
};
use soroban_sdk::{contractevent, contractimpl, Address, Env, Vec};

use crate::{
    extend_ttl, risk, roles, BranchManager, BranchManagerArgs, BranchManagerClient, Error,
    MAX_LIQUIDATION_BATCH,
};

#[contractevent(topics = ["liquidation", "batch"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LiquidationBatch {
    #[topic]
    pub liquidator: Address,
    pub totals: LiquidationTotals,
}

struct Split {
    debt_offset: i128,
    collateral_to_sp: i128,
    collateral_compensation: i128,
    debt_redistributed: i128,
    collateral_redistributed: i128,
    collateral_surplus: i128,
}

fn math<T>(result: Result<T, protocol_shared::math::MathError>) -> Result<T, Error> {
    result.map_err(|_| Error::ArithmeticOverflow)
}

fn add(total: &mut i128, amount: i128) -> Result<(), Error> {
    *total = total.checked_add(amount).ok_or(Error::ArithmeticOverflow)?;
    Ok(())
}

fn penalty_and_surplus(
    env: &Env,
    available_collateral: i128,
    debt: i128,
    penalty: i128,
    price: i128,
) -> Result<(i128, i128), Error> {
    let multiplier = RATE_SCALE
        .checked_add(penalty)
        .ok_or(Error::ArithmeticOverflow)?;
    let maximum_seized = math(mul_div_floor(env, debt, multiplier, price))?;
    let seized = available_collateral.min(maximum_seized);
    Ok((seized, available_collateral - seized))
}

/// Soroban-native equivalent of EbisuBranchManager's
/// `getOffsetAndRedistributionVals` at the pinned reference commit.
///
/// The returned split preserves the same offset, redistribution,
/// compensation, and borrower-surplus accounting while using Lucent's checked
/// fixed-point arithmetic and typed risk parameters.
fn calculate_liquidation_split(
    env: &Env,
    debt: i128,
    collateral: i128,
    available_sp: i128,
    price: i128,
    parameters: &RiskParameters,
) -> Result<Split, Error> {
    if debt <= 0 || collateral <= 0 || price <= 0 {
        return Err(Error::InvalidRedemption);
    }
    let debt_offset = debt.min(available_sp.max(0));
    let collateral_sp_portion = if debt_offset == 0 {
        0
    } else {
        math(mul_div_floor(env, collateral, debt_offset, debt))?
    };
    let collateral_compensation = (collateral_sp_portion / parameters.collateral_gas_comp_divisor)
        .min(parameters.collateral_gas_comp_cap);
    let collateral_for_offset = collateral_sp_portion
        .checked_sub(collateral_compensation)
        .ok_or(Error::ArithmeticOverflow)?;
    let (collateral_to_sp, first_surplus) = penalty_and_surplus(
        env,
        collateral_for_offset,
        debt_offset,
        parameters.liquidation_penalty_sp,
        price,
    )?;
    let debt_redistributed = debt
        .checked_sub(debt_offset)
        .ok_or(Error::ArithmeticOverflow)?;
    let (collateral_redistributed, collateral_surplus) = if debt_redistributed > 0 {
        let remaining = collateral
            .checked_sub(collateral_sp_portion)
            .and_then(|value| value.checked_add(first_surplus))
            .ok_or(Error::ArithmeticOverflow)?;
        penalty_and_surplus(
            env,
            remaining,
            debt_redistributed,
            parameters.liquidation_penalty_redist,
            price,
        )?
    } else {
        (0, first_surplus)
    };
    Ok(Split {
        debt_offset,
        collateral_to_sp,
        collateral_compensation,
        debt_redistributed,
        collateral_redistributed,
        collateral_surplus,
    })
}

#[contractimpl]
impl BranchManager {
    pub fn batch_liquidate_troves(
        env: Env,
        liquidator: Address,
        trove_ids: Vec<u32>,
    ) -> Result<LiquidationTotals, Error> {
        liquidator.require_auth();
        if trove_ids.is_empty() {
            return Err(Error::EmptyLiquidationBatch);
        }
        if trove_ids.len() > MAX_LIQUIDATION_BATCH {
            return Err(Error::LiquidationBatchTooLarge);
        }
        let components = roles(&env)?;
        let price = crate::fetch_price(&env, &components)?.price.price;
        let parameters = risk(&env)?;
        let stability_pool = StabilityPoolClient::new(&env, &components.stability_pool);
        let deposits = stability_pool.total_deposits();
        let reserve = deposits.min(parameters.minimum_stability_pool_balance);
        let mut available_sp = deposits
            .checked_sub(reserve)
            .ok_or(Error::ArithmeticOverflow)?;
        let mut totals = LiquidationTotals {
            debt_offset: 0,
            debt_redistributed: 0,
            collateral_to_sp: 0,
            collateral_redistributed: 0,
            collateral_surplus: 0,
            collateral_compensation: 0,
            troves_liquidated: 0,
        };
        let active_pool = ActivePoolClient::new(&env, &components.active_pool);
        let trove_manager = TroveManagerClient::new(&env, &components.trove_manager);
        let operator = env.current_contract_address();
        let mut surplus_owners = Vec::new(&env);
        let mut surplus_amounts = Vec::new(&env);

        for id in trove_ids.iter() {
            let latest = match trove_manager.try_latest_trove(&id) {
                Ok(Ok(value))
                    if matches!(
                        value.trove.status,
                        TroveStatus::Active | TroveStatus::Zombie
                    ) =>
                {
                    value
                }
                _ => continue,
            };
            let ratio = math(collateral_ratio(
                &env,
                latest.entire_collateral,
                latest.entire_debt,
                price,
            ))?;
            if ratio >= parameters.minimum_collateral_ratio {
                continue;
            }
            let split = calculate_liquidation_split(
                &env,
                latest.entire_debt,
                latest.entire_collateral,
                available_sp,
                price,
                &parameters,
            )?;
            if split.debt_redistributed > 0 && trove_manager.total_stakes() <= latest.trove.stake {
                return Err(Error::CannotRedistribute);
            }

            let closed = trove_manager.close_trove_for_liquidation(&operator, &id);
            if closed.debt != latest.entire_debt || closed.collateral != latest.entire_collateral {
                return Err(Error::InvalidRoleConfiguration);
            }
            BorrowerOperationsClient::new(&env, &components.borrower_operations)
                .on_liquidated(&operator, &id);

            if split.debt_offset > 0 {
                available_sp = available_sp
                    .checked_sub(split.debt_offset)
                    .ok_or(Error::ArithmeticOverflow)?;
            }
            if split.collateral_surplus > 0 {
                surplus_owners.push_back(closed.owner);
                surplus_amounts.push_back(split.collateral_surplus);
            }

            add(&mut totals.debt_offset, split.debt_offset)?;
            add(&mut totals.debt_redistributed, split.debt_redistributed)?;
            add(&mut totals.collateral_to_sp, split.collateral_to_sp)?;
            add(
                &mut totals.collateral_redistributed,
                split.collateral_redistributed,
            )?;
            add(&mut totals.collateral_surplus, split.collateral_surplus)?;
            add(
                &mut totals.collateral_compensation,
                split.collateral_compensation,
            )?;
            totals.troves_liquidated = totals
                .troves_liquidated
                .checked_add(1)
                .ok_or(Error::ArithmeticOverflow)?;
        }

        if totals.troves_liquidated == 0 {
            return Err(Error::NothingToLiquidate);
        }
        // Apply batch effects only after every candidate was evaluated and
        // closed from the same pre-liquidation reward state. Applying a
        // redistribution inside the loop could make a later, initially-safe
        // trove unsafe and order the batch differently from Ebisu/Liquity.
        if totals.debt_offset > 0 {
            stability_pool.offset(&operator, &totals.debt_offset, &totals.collateral_to_sp);
        }
        if totals.debt_redistributed > 0 {
            trove_manager.redistribute(
                &operator,
                &totals.debt_redistributed,
                &totals.collateral_redistributed,
            );
        }
        if totals.collateral_surplus > 0 {
            active_pool.withdraw(
                &operator,
                &components.collateral_surplus_pool,
                &totals.collateral_surplus,
            );
            let surplus_pool =
                CollSurplusPoolClient::new(&env, &components.collateral_surplus_pool);
            for index in 0..surplus_owners.len() {
                surplus_pool.account_surplus(
                    &operator,
                    &surplus_owners.get(index).ok_or(Error::ArithmeticOverflow)?,
                    &surplus_amounts
                        .get(index)
                        .ok_or(Error::ArithmeticOverflow)?,
                );
            }
        }
        if totals.collateral_compensation > 0 {
            active_pool.withdraw(&operator, &liquidator, &totals.collateral_compensation);
        }
        trove_manager.snapshot_after_liquidation(&operator);
        LiquidationBatch {
            liquidator,
            totals: totals.clone(),
        }
        .publish(&env);
        extend_ttl(&env);
        Ok(totals)
    }
}
