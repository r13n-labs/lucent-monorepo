use protocol_shared::{
    branch::BranchManagerClient,
    nft::TroveNftClient,
    pools::{ActivePoolClient, CollSurplusPoolClient},
    stablecoin::{authorize_sac_burn_from_current_contract, StarUsdControllerClient},
    troves::{
        AdjustTroveRequest, BorrowerAdjustTroveRequest, BorrowerOpenTroveRequest, CloseTroveResult,
        OpenTroveRequest, Trove, TroveChange, TroveManagerClient, TroveStatus,
    },
};
use soroban_sdk::{contractimpl, token::TokenClient, Address, Env, MuxedAddress};

use crate::{
    error::Error, storage, ttl, validation, BorrowerOperations, BorrowerOperationsArgs,
    BorrowerOperationsClient,
};

fn add(left: i128, right: i128) -> Result<i128, Error> {
    left.checked_add(right).ok_or(Error::ArithmeticOverflow)
}

fn sub(left: i128, right: i128) -> Result<i128, Error> {
    let value = left.checked_sub(right).ok_or(Error::ArithmeticOverflow)?;
    if value < 0 {
        Err(Error::InvalidAdjustment)
    } else {
        Ok(value)
    }
}

fn adjustment_is_zero(adjustment: &protocol_shared::troves::Adjustment) -> bool {
    adjustment.collateral_deposit == 0
        && adjustment.collateral_withdrawal == 0
        && adjustment.debt_increase == 0
        && adjustment.debt_repayment == 0
}

fn validate_adjustment(adjustment: &protocol_shared::troves::Adjustment) -> Result<(), Error> {
    if [
        adjustment.collateral_deposit,
        adjustment.collateral_withdrawal,
        adjustment.debt_increase,
        adjustment.debt_repayment,
    ]
    .iter()
    .any(|value| *value < 0)
        || (adjustment.collateral_deposit > 0 && adjustment.collateral_withdrawal > 0)
        || (adjustment.debt_increase > 0 && adjustment.debt_repayment > 0)
    {
        return Err(Error::InvalidAdjustment);
    }
    Ok(())
}

fn require_adjustment_authority(
    env: &Env,
    request: &BorrowerAdjustTroveRequest,
    trove: &Trove,
    owner: &Address,
) -> Result<(), Error> {
    request.caller.require_auth();
    if request.caller == *owner {
        return Ok(());
    }
    if trove.status != TroveStatus::Active {
        return Err(Error::TroveNotActive);
    }
    if !adjustment_is_zero(&request.adjustment) || request.new_annual_rate.is_none() {
        return Err(Error::UnauthorizedInterestManager);
    }
    let delegate = storage::delegate(env, trove.id).ok_or(Error::UnauthorizedInterestManager)?;
    if delegate.account != request.caller {
        return Err(Error::UnauthorizedInterestManager);
    }
    let rate = request
        .new_annual_rate
        .ok_or(Error::UnauthorizedInterestManager)?;
    if rate < delegate.minimum_rate || rate > delegate.maximum_rate {
        return Err(Error::InvalidInterestRate);
    }
    let executable_at = trove
        .last_rate_change_at
        .checked_add(delegate.minimum_change_period)
        .ok_or(Error::ArithmeticOverflow)?;
    if env.ledger().timestamp() < executable_at {
        return Err(Error::RateChangeTooSoon);
    }
    Ok(())
}

#[contractimpl]
impl BorrowerOperations {
    pub fn open_trove(env: Env, request: BorrowerOpenTroveRequest) -> Result<Trove, Error> {
        request.owner.require_auth();
        if request.collateral_amount <= 0
            || request.borrowed_amount <= 0
            || request.maximum_upfront_fee < 0
        {
            return Err(Error::InvalidAmount);
        }
        validation::require_opening(&env, &request.owner)?;
        let roles = storage::roles(&env)?;
        let parameters = validation::parameters(&env)?;
        let trove_manager = TroveManagerClient::new(&env, &roles.trove_manager);
        let mut quote_change = TroveChange::zero();
        quote_change.debt_increase = request.borrowed_amount;
        let effective_rate = match &request.batch_manager {
            Some(manager) => {
                if storage::batch_manager(&env, manager).is_none() {
                    return Err(Error::BatchManagerNotRegistered);
                }
                let latest_batch = trove_manager.latest_batch(manager);
                let rate = latest_batch.batch.annual_interest_rate;
                if request.annual_interest_rate != rate {
                    return Err(Error::InvalidInterestRate);
                }
                quote_change.accrued_batch_management_fee = latest_batch.accrued_management_fee;
                quote_change.old_weighted_recorded_debt = latest_batch.weighted_recorded_debt;
                quote_change.new_weighted_recorded_debt = validation::weighted(
                    add(
                        latest_batch.debt_without_redistribution,
                        request.borrowed_amount,
                    )?,
                    rate,
                )?;
                rate
            }
            None => {
                quote_change.new_weighted_recorded_debt =
                    validation::weighted(request.borrowed_amount, request.annual_interest_rate)?;
                request.annual_interest_rate
            }
        };
        validation::require_rate(effective_rate, &parameters)?;
        let upfront_fee = validation::quote_upfront_fee(
            &env,
            request.borrowed_amount,
            &quote_change,
            &parameters,
        )?;
        validation::require_fee(upfront_fee, request.maximum_upfront_fee)?;
        let total_debt = add(request.borrowed_amount, upfront_fee)?;
        if total_debt < parameters.minimum_debt {
            return Err(Error::BelowMinimumDebt);
        }
        let price = validation::price(&env)?;
        validation::require_trove_ratio(
            &env,
            request.collateral_amount,
            total_debt,
            price,
            validation::required_ratio(&parameters, request.batch_manager.is_some())?,
        )?;
        validation::require_system_ratio(
            &env,
            request.collateral_amount,
            0,
            total_debt,
            0,
            price,
            parameters.critical_collateral_ratio,
        )?;
        validation::require_debt_cap(&env, request.borrowed_amount, &parameters)?;

        let operator = env.current_contract_address();
        ActivePoolClient::new(&env, &roles.active_pool).deposit(
            &operator,
            &request.owner,
            &request.collateral_amount,
        );
        let trove = trove_manager.open_trove(
            &operator,
            &OpenTroveRequest {
                owner: request.owner.clone(),
                borrowed_amount: request.borrowed_amount,
                collateral_amount: request.collateral_amount,
                annual_interest_rate: effective_rate,
                upfront_fee,
                batch_manager: request.batch_manager,
                ordering_hint: request.ordering_hint,
            },
        );
        StarUsdControllerClient::new(&env, &roles.star_usd_controller).mint(
            &operator,
            &request.owner,
            &request.borrowed_amount,
        );
        ttl::extend_instance(&env);
        Ok(trove)
    }

    pub fn adjust_trove(env: Env, request: BorrowerAdjustTroveRequest) -> Result<Trove, Error> {
        validate_adjustment(&request.adjustment)?;
        if adjustment_is_zero(&request.adjustment) && request.new_annual_rate.is_none() {
            return Err(Error::InvalidAdjustment);
        }
        let roles = storage::roles(&env)?;
        let trove_manager = TroveManagerClient::new(&env, &roles.trove_manager);
        let latest = trove_manager.latest_trove(&request.trove_id);
        if !matches!(
            latest.trove.status,
            TroveStatus::Active | TroveStatus::Zombie
        ) {
            return Err(Error::TroveNotActive);
        }
        let owner = TroveNftClient::new(&env, &roles.trove_nft).owner_of(&request.trove_id);
        require_adjustment_authority(&env, &request, &latest.trove, &owner)?;
        if request.caller != owner && latest.trove.batch_manager.is_some() {
            return Err(Error::UnauthorizedInterestManager);
        }
        if request.caller != owner && !adjustment_is_zero(&request.adjustment) {
            return Err(Error::NotTroveOwner);
        }
        let parameters = validation::parameters(&env)?;
        let effective_old_rate = match &latest.trove.batch_manager {
            Some(manager) => {
                trove_manager
                    .latest_batch(manager)
                    .batch
                    .annual_interest_rate
            }
            None => latest.trove.annual_interest_rate,
        };
        let effective_new_rate = request.new_annual_rate.unwrap_or(effective_old_rate);
        if latest.trove.batch_manager.is_some() && request.new_annual_rate.is_some() {
            return Err(Error::InvalidBatchManager);
        }
        validation::require_rate(effective_new_rate, &parameters)?;
        let rate_changed = effective_new_rate != effective_old_rate;
        // Shutdown is Lucent's irreversible final-unwind state, not a second
        // mint pause. Match Ebisu by rejecting every trove adjustment,
        // including collateral deposits and debt repayments; owners unwind
        // through close_trove and users may use urgent redemption.
        if validation::shutdown(&env)? {
            return Err(Error::ProtocolShutdown);
        }
        if request.adjustment.debt_increase > 0 {
            validation::require_minting(&env)?;
            validation::require_debt_cap(&env, request.adjustment.debt_increase, &parameters)?;
        }

        let debt_before_fee = sub(
            add(latest.entire_debt, request.adjustment.debt_increase)?,
            request.adjustment.debt_repayment,
        )?;
        let collateral = sub(
            add(
                latest.entire_collateral,
                request.adjustment.collateral_deposit,
            )?,
            request.adjustment.collateral_withdrawal,
        )?;
        let mut quote_change = TroveChange::zero();
        quote_change.debt_increase = request.adjustment.debt_increase;
        quote_change.debt_decrease = request.adjustment.debt_repayment;
        quote_change.redist_debt_gain = latest.redistributed_debt_gain;
        if let Some(manager) = &latest.trove.batch_manager {
            let latest_batch = trove_manager.latest_batch(manager);
            let batch_future_debt = sub(
                add(
                    add(
                        latest_batch.debt_without_redistribution,
                        latest.redistributed_debt_gain,
                    )?,
                    request.adjustment.debt_increase,
                )?,
                request.adjustment.debt_repayment,
            )?;
            quote_change.accrued_batch_management_fee = latest_batch.accrued_management_fee;
            quote_change.old_weighted_recorded_debt = latest_batch.weighted_recorded_debt;
            quote_change.new_weighted_recorded_debt =
                validation::weighted(batch_future_debt, effective_new_rate)?;
            quote_change.old_weighted_batch_fee = latest_batch.weighted_management_fee;
            quote_change.new_weighted_batch_fee =
                validation::weighted(batch_future_debt, latest_batch.batch.annual_management_fee)?;
        } else {
            quote_change.old_weighted_recorded_debt =
                validation::weighted(latest.trove.debt, effective_old_rate)?;
            quote_change.new_weighted_recorded_debt =
                validation::weighted(debt_before_fee, effective_new_rate)?;
        }
        let within_cooldown = env.ledger().timestamp()
            < latest
                .trove
                .last_rate_change_at
                .checked_add(parameters.rate_change_cooldown)
                .ok_or(Error::ArithmeticOverflow)?;
        let fee_basis = request
            .adjustment
            .debt_increase
            .checked_add(if rate_changed && within_cooldown {
                latest.entire_debt
            } else {
                0
            })
            .ok_or(Error::ArithmeticOverflow)?;
        let upfront_fee =
            validation::quote_upfront_fee(&env, fee_basis, &quote_change, &parameters)?;
        validation::require_fee(upfront_fee, request.maximum_upfront_fee)?;
        let debt = add(debt_before_fee, upfront_fee)?;
        if debt < parameters.minimum_debt {
            return Err(Error::BelowMinimumDebt);
        }
        let price = validation::price(&env)?;
        validation::require_trove_ratio(
            &env,
            collateral,
            debt,
            price,
            validation::required_ratio(&parameters, latest.trove.batch_manager.is_some())?,
        )?;
        validation::require_adjustment_system_ratio(
            &env,
            &request.adjustment,
            upfront_fee,
            price,
            parameters.critical_collateral_ratio,
        )?;

        let operator = env.current_contract_address();
        let active_pool = ActivePoolClient::new(&env, &roles.active_pool);
        if request.adjustment.collateral_deposit > 0 {
            active_pool.deposit(&operator, &owner, &request.adjustment.collateral_deposit);
        }
        let trove = trove_manager.adjust_trove(
            &operator,
            &AdjustTroveRequest {
                trove_id: request.trove_id,
                adjustment: request.adjustment.clone(),
                new_annual_rate: request.new_annual_rate,
                upfront_fee,
                ordering_hint: request.ordering_hint,
            },
        );
        let controller = StarUsdControllerClient::new(&env, &roles.star_usd_controller);
        if request.adjustment.debt_increase > 0 {
            controller.mint(&operator, &owner, &request.adjustment.debt_increase);
        }
        if request.adjustment.debt_repayment > 0 {
            controller.burn(&operator, &owner, &request.adjustment.debt_repayment);
        }
        if request.adjustment.collateral_withdrawal > 0 {
            active_pool.withdraw(&operator, &owner, &request.adjustment.collateral_withdrawal);
        }
        ttl::extend_instance(&env);
        Ok(trove)
    }

    pub fn close_trove(
        env: Env,
        owner: Address,
        trove_id: u32,
        maximum_debt: i128,
    ) -> Result<CloseTroveResult, Error> {
        if maximum_debt <= 0 {
            return Err(Error::InvalidAmount);
        }
        owner.require_auth();
        let roles = storage::roles(&env)?;
        let trove_manager = TroveManagerClient::new(&env, &roles.trove_manager);
        let latest = trove_manager.latest_trove(&trove_id);
        if !matches!(
            latest.trove.status,
            TroveStatus::Active | TroveStatus::Zombie
        ) {
            return Err(Error::TroveNotActive);
        }
        if TroveNftClient::new(&env, &roles.trove_nft).owner_of(&trove_id) != owner {
            return Err(Error::NotTroveOwner);
        }
        if latest.entire_debt > maximum_debt {
            return Err(Error::MaximumDebtExceeded);
        }
        if !validation::shutdown(&env)? {
            // A new failure applies shutdown before this fetch returns. That
            // permits owner unwind; any later failure rolls everything back.
            let fetched = BranchManagerClient::new(&env, &roles.branch_manager).fetch_price();
            if !fetched.new_failure {
                let parameters = validation::parameters(&env)?;
                validation::require_system_ratio(
                    &env,
                    0,
                    latest.entire_collateral,
                    0,
                    latest.entire_debt,
                    fetched.price.price,
                    parameters.critical_collateral_ratio,
                )?;
            }
        }
        let operator = env.current_contract_address();
        let star_usd = storage::star_usd(&env)?;
        TokenClient::new(&env, &star_usd).transfer(
            &owner,
            MuxedAddress::from(operator.clone()),
            &maximum_debt,
        );
        let result = trove_manager.close_trove(&operator, &trove_id);
        if result.debt > maximum_debt {
            return Err(Error::MaximumDebtExceeded);
        }
        if result.debt > 0 {
            authorize_sac_burn_from_current_contract(&env, &star_usd, result.debt);
            StarUsdControllerClient::new(&env, &roles.star_usd_controller).burn(
                &operator,
                &operator,
                &result.debt,
            );
        }
        let refund = maximum_debt
            .checked_sub(result.debt)
            .ok_or(Error::ArithmeticOverflow)?;
        if refund > 0 {
            TokenClient::new(&env, &star_usd).transfer(
                &operator,
                MuxedAddress::from(owner.clone()),
                &refund,
            );
        }
        if result.collateral > 0 {
            ActivePoolClient::new(&env, &roles.active_pool).withdraw(
                &operator,
                &owner,
                &result.collateral,
            );
        }
        storage::set_delegate(&env, trove_id, None);
        ttl::extend_instance(&env);
        Ok(result)
    }

    pub fn claim_surplus(env: Env, owner: Address) -> Result<i128, Error> {
        owner.require_auth();
        let roles = storage::roles(&env)?;
        let amount = CollSurplusPoolClient::new(&env, &roles.collateral_surplus_pool)
            .claim(&env.current_contract_address(), &owner);
        ttl::extend_instance(&env);
        Ok(amount)
    }

    pub fn on_liquidated(env: Env, operator: Address, trove_id: u32) -> Result<(), Error> {
        let roles = storage::roles(&env)?;
        if operator != roles.trove_manager && operator != roles.branch_manager {
            return Err(Error::InvalidComponent);
        }
        operator.require_auth();
        storage::set_delegate(&env, trove_id, None);
        ttl::extend_instance(&env);
        Ok(())
    }

    /// Called atomically by the branch Trove NFT after ownership changes.
    /// Owner-specific rate delegation never follows the trove to a buyer.
    pub fn on_trove_transfer(
        env: Env,
        operator: Address,
        trove_id: u32,
        _from: Address,
        _to: Address,
    ) -> Result<(), Error> {
        let roles = storage::roles(&env)?;
        if operator != roles.trove_nft {
            return Err(Error::InvalidComponent);
        }
        operator.require_auth();
        if storage::delegate(&env, trove_id).is_some() {
            storage::set_delegate(&env, trove_id, None);
            crate::events::DelegateChanged {
                trove_id,
                delegate: None,
            }
            .publish(&env);
        }
        ttl::extend_instance(&env);
        Ok(())
    }
}
