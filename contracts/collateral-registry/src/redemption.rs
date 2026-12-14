use protocol_shared::{
    branch::BranchManagerClient,
    math::{decimal_pow, mul_div_floor},
    stablecoin::{authorize_sac_burn_from_current_contract, StarUsdControllerClient},
    troves::RATE_SCALE,
};
use soroban_sdk::{
    contractimpl, contracttype,
    token::{StellarAssetClient, TokenClient},
    Address, Env, MuxedAddress, Vec,
};

use crate::{
    error::Error,
    events::{BaseRateUpdated, RedemptionProcessed},
    storage, ttl,
    types::RegistryRedemptionResult,
    CollateralRegistry, CollateralRegistryArgs, CollateralRegistryClient,
};

const ONE_MINUTE_SECONDS: u64 = 60;
/// Per-minute decay in 14-decimal fixed point. Parameter changes require a
/// reviewed registry upgrade because they affect every collateral branch.
const REDEMPTION_MINUTE_DECAY: i128 = 99_807_644_357_562;

#[contracttype]
#[derive(Clone)]
struct BranchQuote {
    branch_manager: Address,
    total_debt: i128,
    unbacked_debt: i128,
    price: i128,
    fee_floor: i128,
}

// Quotes, unbacked debt, redeemable debt, total debt, and maximum fee floor.
type RedemptionQuotes = (Vec<BranchQuote>, i128, i128, i128, i128);

fn math<T>(result: Result<T, protocol_shared::math::MathError>) -> Result<T, Error> {
    result.map_err(|_| Error::ArithmeticOverflow)
}

fn minutes_since_fee_operation(env: &Env) -> Result<u64, Error> {
    Ok(env
        .ledger()
        .timestamp()
        .checked_sub(storage::last_fee_operation_time(env)?)
        .ok_or(Error::InvalidRegistryState)?
        / ONE_MINUTE_SECONDS)
}

fn decayed_base_rate(env: &Env) -> Result<i128, Error> {
    let decay = math(decimal_pow(
        env,
        REDEMPTION_MINUTE_DECAY,
        minutes_since_fee_operation(env)?,
    ))?;
    math(mul_div_floor(
        env,
        storage::base_rate(env)?,
        decay,
        RATE_SCALE,
    ))
}

fn updated_base_rate(env: &Env, amount: i128, total_debt: i128) -> Result<i128, Error> {
    if amount < 0 || total_debt <= 0 {
        return Err(Error::NoRedeemableDebt);
    }
    let redeemed_fraction = math(mul_div_floor(env, amount, RATE_SCALE, total_debt))?;
    Ok(decayed_base_rate(env)?
        .checked_add(redeemed_fraction)
        .ok_or(Error::ArithmeticOverflow)?
        .min(RATE_SCALE))
}

fn update_base_rate(env: &Env, amount: i128, total_debt: i128) -> Result<(), Error> {
    let rate = updated_base_rate(env, amount, total_debt)?;
    storage::set_base_rate(env, rate);
    let minutes = minutes_since_fee_operation(env)?;
    let timestamp = storage::last_fee_operation_time(env)?
        .checked_add(
            minutes
                .checked_mul(ONE_MINUTE_SECONDS)
                .ok_or(Error::ArithmeticOverflow)?,
        )
        .ok_or(Error::ArithmeticOverflow)?;
    storage::set_last_fee_operation_time(env, timestamp);
    BaseRateUpdated {
        base_rate: rate,
        fee_operation_time: timestamp,
    }
    .publish(env);
    Ok(())
}

fn branch_rate(redemption_fee_floor: i128, base_rate: i128) -> Result<i128, Error> {
    if !(0..=RATE_SCALE).contains(&redemption_fee_floor) {
        return Err(Error::InvalidRegistryState);
    }
    Ok(redemption_fee_floor
        .checked_add(base_rate)
        .ok_or(Error::ArithmeticOverflow)?
        .min(RATE_SCALE))
}

fn quotes(env: &Env) -> Result<Option<RedemptionQuotes>, Error> {
    let mut result = Vec::new(env);
    let mut total_unbacked_debt = 0_i128;
    let mut total_redeemable_debt = 0_i128;
    let mut total_debt = 0_i128;
    let mut maximum_fee_floor = 0_i128;
    for token in storage::read_tokens(env).iter() {
        if !storage::branch_active(env, &token) {
            continue;
        }
        let branch = storage::read_branch(env, &token)?;
        let manager = BranchManagerClient::new(env, &branch.branch_manager);
        let state = manager.redemption_state();
        if state.new_shutdown {
            // Stop before redemption can exhaust the budget and undo shutdown.
            return Ok(None);
        }
        maximum_fee_floor = maximum_fee_floor.max(state.redemption_fee_floor);
        let debt = state.total_debt;
        total_debt = total_debt
            .checked_add(debt)
            .ok_or(Error::ArithmeticOverflow)?;
        if !state.redeemable || debt <= 0 {
            continue;
        }
        total_unbacked_debt = total_unbacked_debt
            .checked_add(state.unbacked_debt)
            .ok_or(Error::ArithmeticOverflow)?;
        total_redeemable_debt = total_redeemable_debt
            .checked_add(debt)
            .ok_or(Error::ArithmeticOverflow)?;
        result.push_back(BranchQuote {
            branch_manager: branch.branch_manager,
            total_debt: debt,
            unbacked_debt: state.unbacked_debt,
            price: state.price,
            fee_floor: state.redemption_fee_floor,
        });
    }
    Ok(Some((
        result,
        total_unbacked_debt,
        total_redeemable_debt,
        total_debt,
        maximum_fee_floor,
    )))
}

fn zero_redemption(env: &Env, redeemer: Address, amount: i128) -> RegistryRedemptionResult {
    let result = RegistryRedemptionResult {
        requested_debt: amount,
        allocated_debt: 0,
        redeemed_debt: 0,
        collateral_sent: 0,
        collateral_fee: 0,
        branches_used: 0,
    };
    RedemptionProcessed {
        redeemer,
        result: result.clone(),
    }
    .publish(env);
    ttl::extend_instance_ttl(env);
    result
}

#[contractimpl]
impl CollateralRegistry {
    /// The caller's iteration budget is shared across branches; zero removes
    /// that cap. Callers must simulate to fit the network's resource limits.
    pub fn redeem_collateral(
        env: Env,
        redeemer: Address,
        amount: i128,
        maximum_fee: i128,
        max_iterations: u32,
    ) -> Result<RegistryRedemptionResult, Error> {
        redeemer.require_auth();
        if amount <= 0 {
            return Err(Error::InvalidRedemptionAmount);
        }
        if !(0..=RATE_SCALE).contains(&maximum_fee) {
            return Err(Error::InvalidMaximumFee);
        }
        let Some((
            branch_quotes,
            total_unbacked_debt,
            total_redeemable_debt,
            total_debt,
            maximum_fee_floor,
        )) = quotes(&env)?
        else {
            // No caller tokens or fee state have changed. Retry after shutdown.
            return Ok(zero_redemption(&env, redeemer, amount));
        };
        let using_unbacked = total_unbacked_debt > 0;
        let total_weight = if using_unbacked {
            total_unbacked_debt
        } else {
            total_redeemable_debt
        };
        if total_debt <= 0 {
            return Err(Error::NoRedeemableDebt);
        }
        let allocated_debt = if using_unbacked {
            amount.min(total_weight)
        } else {
            amount
        };
        let quoted_base_rate = updated_base_rate(&env, allocated_debt, total_debt)?;
        // Ordinary redemption checks fees even for already shut-down branches.
        if branch_rate(maximum_fee_floor, quoted_base_rate)? > maximum_fee {
            return Err(Error::InvalidMaximumFee);
        }
        if total_weight == 0 {
            update_base_rate(&env, 0, total_debt)?;
            return Ok(zero_redemption(&env, redeemer, amount));
        }
        let mut remaining_debt = allocated_debt;
        let mut remaining_weight = total_weight;
        let mut redeemed_debt = 0_i128;
        let mut collateral_sent = 0_i128;
        let mut collateral_fee = 0_i128;
        let mut branches_used = 0_u32;
        let mut remaining_iterations = if max_iterations == 0 {
            u32::MAX
        } else {
            max_iterations
        };
        // Take the caller-authorized, argument-stable maximum into protocol
        // custody before calculating the exact dynamic burn amount. Accrued
        // interest can change between simulation and inclusion, so asking the
        // account to authorize the eventual burn directly is not reliable.
        let star_usd = storage::read_star_usd(&env)?;
        let registry = env.current_contract_address();
        TokenClient::new(&env, &star_usd).transfer(
            &redeemer,
            MuxedAddress::from(registry.clone()),
            &amount,
        );

        for quote in branch_quotes.iter() {
            if remaining_debt == 0 || remaining_weight == 0 || remaining_iterations == 0 {
                break;
            }
            let weight = if using_unbacked {
                quote.unbacked_debt
            } else {
                quote.total_debt
            };
            if weight <= 0 {
                continue;
            }
            let allocation = math(mul_div_floor(
                &env,
                remaining_debt,
                weight,
                remaining_weight,
            ))?;
            remaining_weight = remaining_weight
                .checked_sub(weight)
                .ok_or(Error::ArithmeticOverflow)?;
            if allocation == 0 {
                continue;
            }
            let rate = quote
                .fee_floor
                .checked_add(quoted_base_rate)
                .ok_or(Error::ArithmeticOverflow)?
                .min(RATE_SCALE);
            if rate > maximum_fee {
                return Err(Error::InvalidMaximumFee);
            }
            let result = BranchManagerClient::new(&env, &quote.branch_manager).redeem_collateral(
                &env.current_contract_address(),
                &redeemer,
                &allocation,
                &quote.price,
                &rate,
                &remaining_iterations,
            );
            remaining_iterations = remaining_iterations
                .checked_sub(result.iterations)
                .ok_or(Error::InvalidRegistryState)?;
            remaining_debt = remaining_debt
                .checked_sub(result.redeemed_debt)
                .ok_or(Error::InvalidRegistryState)?;
            redeemed_debt = redeemed_debt
                .checked_add(result.redeemed_debt)
                .ok_or(Error::ArithmeticOverflow)?;
            collateral_sent = collateral_sent
                .checked_add(result.collateral_sent)
                .ok_or(Error::ArithmeticOverflow)?;
            collateral_fee = collateral_fee
                .checked_add(result.collateral_fee)
                .ok_or(Error::ArithmeticOverflow)?;
            if result.redeemed_debt > 0 {
                branches_used = branches_used
                    .checked_add(1)
                    .ok_or(Error::ArithmeticOverflow)?;
            }
        }

        if redeemed_debt > 0 {
            update_base_rate(&env, redeemed_debt, total_debt)?;
            let controller = match StellarAssetClient::new(&env, &star_usd).try_admin() {
                Ok(Ok(address)) => address,
                _ => return Err(Error::InvalidStarUSDController),
            };
            authorize_sac_burn_from_current_contract(&env, &star_usd, redeemed_debt);
            StarUsdControllerClient::new(&env, &controller).burn(
                &registry,
                &registry,
                &redeemed_debt,
            );
        }
        let refund = amount
            .checked_sub(redeemed_debt)
            .ok_or(Error::InvalidRegistryState)?;
        if refund > 0 {
            TokenClient::new(&env, &star_usd).transfer(
                &registry,
                MuxedAddress::from(redeemer.clone()),
                &refund,
            );
        }
        let result = RegistryRedemptionResult {
            requested_debt: amount,
            allocated_debt,
            redeemed_debt,
            collateral_sent,
            collateral_fee,
            branches_used,
        };
        RedemptionProcessed {
            redeemer,
            result: result.clone(),
        }
        .publish(&env);
        ttl::extend_instance_ttl(&env);
        Ok(result)
    }

    pub fn base_rate(env: Env) -> Result<i128, Error> {
        storage::base_rate(&env)
    }

    pub fn decayed_base_rate(env: Env) -> Result<i128, Error> {
        decayed_base_rate(&env)
    }

    pub fn preview_branch_redemption_rate(
        env: Env,
        token: Address,
        amount: i128,
    ) -> Result<i128, Error> {
        if amount < 0 {
            return Err(Error::InvalidRedemptionAmount);
        }
        let branch = storage::read_branch(&env, &token)?;
        let branch_state =
            BranchManagerClient::new(&env, &branch.branch_manager).redemption_state();
        let (_, _, _, total_debt, _) = quotes(&env)?.ok_or(Error::NoRedeemableDebt)?;
        branch_rate(
            branch_state.redemption_fee_floor,
            updated_base_rate(&env, amount, total_debt)?,
        )
    }

    pub fn redemption_iteration_limit() -> u32 {
        // Retain the discovery API: only the argument's u32 range limits callers.
        u32::MAX
    }
}
