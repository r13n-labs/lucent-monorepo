use protocol_shared::{
    math::{collateral_ratio, mul_div_floor},
    ordering::SortedTrovesClient,
    pools::ActivePoolClient,
    price_feed::PriceFeedClient,
    stablecoin::{authorize_sac_burn_from_current_contract, StarUsdControllerClient},
    troves::{RedemptionResult, TroveManagerClient, TroveStatus, RATE_SCALE},
};
use soroban_sdk::{
    contractevent, contractimpl, token::TokenClient, Address, Env, MuxedAddress, Vec,
};

use crate::{
    extend_ttl, risk, roles, BranchManager, BranchManagerArgs, BranchManagerClient, Error,
};

#[contractevent(topics = ["redemption", "processed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RedemptionProcessed {
    #[topic]
    pub redeemer: Address,
    pub result: RedemptionResult,
}

fn math<T>(result: Result<T, protocol_shared::math::MathError>) -> Result<T, Error> {
    result.map_err(|_| Error::ArithmeticOverflow)
}

fn redemption_lots(
    env: &Env,
    maximum_debt: i128,
    trove_debt: i128,
    trove_collateral: i128,
    price: i128,
    rate: i128,
) -> Result<(i128, i128, i128), Error> {
    let debt_lot = trove_debt.min(maximum_debt);
    let corresponding_collateral = math(mul_div_floor(env, debt_lot, RATE_SCALE, price))?;
    let fee = math(mul_div_floor(
        env,
        corresponding_collateral,
        rate,
        RATE_SCALE,
    ))?;
    let collateral_lot = corresponding_collateral
        .checked_sub(fee)
        .ok_or(Error::ArithmeticOverflow)?;
    if collateral_lot > trove_collateral {
        return Err(Error::InvalidRedemption);
    }
    Ok((debt_lot, collateral_lot, fee))
}

#[contractimpl]
impl BranchManager {
    /// Registry-only sequential redemption, starting with a pending zombie and
    /// then the lowest-interest active troves. Zero removes the iteration cap.
    pub fn redeem_collateral(
        env: Env,
        operator: Address,
        redeemer: Address,
        amount: i128,
        price: i128,
        redemption_rate: i128,
        max_iterations: u32,
    ) -> Result<RedemptionResult, Error> {
        let components = roles(&env)?;
        if operator != components.collateral_registry {
            return Err(Error::UnauthorizedOperator);
        }
        operator.require_auth();
        if amount <= 0 || price <= 0 || !(0..=RATE_SCALE).contains(&redemption_rate) {
            return Err(Error::InvalidRedemption);
        }
        let fetched = PriceFeedClient::new(&env, &components.price_feed)
            .fetch_redemption_price(&env.current_contract_address());
        let redemption_price = crate::handle_price_fetch(&env, &components, fetched)?
            .price
            .price;
        let parameters = risk(&env)?;
        let trove_manager = TroveManagerClient::new(&env, &components.trove_manager);
        let sorted = SortedTrovesClient::new(&env, &components.sorted_troves);
        let limit = if max_iterations == 0 {
            u32::MAX
        } else {
            max_iterations
        };
        let mut remaining = amount;
        let mut collateral_sent = 0_i128;
        let mut collateral_fee = 0_i128;
        let mut iterations = 0_u32;
        let mut current = match trove_manager.last_zombie_trove() {
            Some(id) => Some(id),
            None => sorted.head(),
        };

        while let Some(id) = current {
            if remaining == 0 || iterations >= limit {
                break;
            }
            iterations += 1;
            let latest = trove_manager.latest_trove(&id);
            current = if latest.trove.status == TroveStatus::Zombie {
                sorted.head()
            } else {
                sorted.next(&id)
            };
            if latest.entire_debt == 0 {
                continue;
            }
            let ratio = math(collateral_ratio(
                &env,
                latest.entire_collateral,
                latest.entire_debt,
                price,
            ))?;
            if ratio < RATE_SCALE {
                continue;
            }
            let (debt_lot, collateral_lot, fee) = redemption_lots(
                &env,
                remaining,
                latest.entire_debt,
                latest.entire_collateral,
                redemption_price,
                redemption_rate,
            )?;
            trove_manager.redeem_trove(
                &env.current_contract_address(),
                &id,
                &debt_lot,
                &collateral_lot,
                &parameters.minimum_debt,
            );
            remaining = remaining
                .checked_sub(debt_lot)
                .ok_or(Error::ArithmeticOverflow)?;
            collateral_sent = collateral_sent
                .checked_add(collateral_lot)
                .ok_or(Error::ArithmeticOverflow)?;
            collateral_fee = collateral_fee
                .checked_add(fee)
                .ok_or(Error::ArithmeticOverflow)?;
        }

        let redeemed_debt = amount
            .checked_sub(remaining)
            .ok_or(Error::ArithmeticOverflow)?;
        if collateral_sent > 0 {
            ActivePoolClient::new(&env, &components.active_pool).withdraw(
                &env.current_contract_address(),
                &redeemer,
                &collateral_sent,
            );
        }
        let result = RedemptionResult {
            requested_debt: amount,
            redeemed_debt,
            collateral_sent,
            collateral_fee,
            iterations,
        };
        RedemptionProcessed {
            redeemer,
            result: result.clone(),
        }
        .publish(&env);
        extend_ttl(&env);
        Ok(result)
    }

    pub fn urgent_redemption(
        env: Env,
        redeemer: Address,
        amount: i128,
        trove_ids: Vec<u32>,
        minimum_collateral: i128,
    ) -> Result<RedemptionResult, Error> {
        redeemer.require_auth();
        if amount <= 0
            || minimum_collateral < 0
            || trove_ids.is_empty()
            // Urgent redemption retains its separately measured one-trove bound.
            || trove_ids.len() > 1
        {
            return Err(Error::InvalidRedemption);
        }
        let components = roles(&env)?;
        if ActivePoolClient::new(&env, &components.active_pool).shutdown_at() == 0 {
            return Err(Error::NotShutdown);
        }
        let price = crate::fetch_price(&env, &components)?.price.price;
        let parameters = risk(&env)?;
        let trove_manager = TroveManagerClient::new(&env, &components.trove_manager);
        let branch_manager = env.current_contract_address();
        let controller = StarUsdControllerClient::new(&env, &components.star_usd_controller);
        let star_usd = controller.sac();
        TokenClient::new(&env, &star_usd).transfer(
            &redeemer,
            MuxedAddress::from(branch_manager.clone()),
            &amount,
        );
        let mut remaining = amount;
        let mut collateral_sent = 0_i128;
        let mut iterations = 0_u32;
        for id in trove_ids.iter() {
            if remaining == 0 {
                break;
            }
            iterations += 1;
            let latest = match trove_manager.try_latest_trove(&id) {
                Ok(Ok(value))
                    if matches!(
                        value.trove.status,
                        TroveStatus::Active | TroveStatus::Zombie
                    ) && value.entire_debt > 0 =>
                {
                    value
                }
                _ => continue,
            };
            let multiplier = RATE_SCALE
                .checked_add(parameters.urgent_redemption_bonus)
                .ok_or(Error::ArithmeticOverflow)?;
            let debt_lot = remaining.min(latest.entire_debt);
            let mut collateral_lot = math(mul_div_floor(&env, debt_lot, multiplier, price))?;
            let actual_debt_lot = if collateral_lot > latest.entire_collateral {
                collateral_lot = latest.entire_collateral;
                math(mul_div_floor(&env, collateral_lot, price, multiplier))?
            } else {
                debt_lot
            };
            if actual_debt_lot == 0 {
                continue;
            }
            trove_manager.redeem_trove(
                &env.current_contract_address(),
                &id,
                &actual_debt_lot,
                &collateral_lot,
                &0_i128,
            );
            remaining = remaining
                .checked_sub(actual_debt_lot)
                .ok_or(Error::ArithmeticOverflow)?;
            collateral_sent = collateral_sent
                .checked_add(collateral_lot)
                .ok_or(Error::ArithmeticOverflow)?;
        }
        if collateral_sent < minimum_collateral {
            return Err(Error::InvalidRedemption);
        }
        let redeemed_debt = amount
            .checked_sub(remaining)
            .ok_or(Error::ArithmeticOverflow)?;
        if redeemed_debt == 0 {
            return Err(Error::InvalidRedemption);
        }
        let active_pool = ActivePoolClient::new(&env, &components.active_pool);
        if collateral_sent > 0 {
            active_pool.withdraw(&env.current_contract_address(), &redeemer, &collateral_sent);
        }
        authorize_sac_burn_from_current_contract(&env, &star_usd, redeemed_debt);
        controller.burn(&branch_manager, &branch_manager, &redeemed_debt);
        if remaining > 0 {
            TokenClient::new(&env, &star_usd).transfer(
                &branch_manager,
                MuxedAddress::from(redeemer.clone()),
                &remaining,
            );
        }
        let result = RedemptionResult {
            requested_debt: amount,
            redeemed_debt,
            collateral_sent,
            collateral_fee: 0,
            iterations,
        };
        RedemptionProcessed {
            redeemer,
            result: result.clone(),
        }
        .publish(&env);
        extend_ttl(&env);
        Ok(result)
    }
}
