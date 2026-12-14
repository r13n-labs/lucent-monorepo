use protocol_shared::{
    nft::TroveNftClient,
    troves::{
        BatchSwitchRequest, BatchUpdateRequest, InterestBatchManager, InterestDelegate,
        OrderingHint, TroveChange, TroveManagerClient, TroveStatus,
    },
};
use soroban_sdk::{contractimpl, Address, Env};

use crate::{
    error::Error,
    events::{
        BatchManagerRegistered, BatchMembershipChanged, BatchParametersUpdated, DelegateChanged,
    },
    storage, ttl, validation, BorrowerOperations, BorrowerOperationsArgs, BorrowerOperationsClient,
};

#[contractimpl]
impl BorrowerOperations {
    /// The owner selects the individual delegate's interval, including zero.
    /// The branch's minimum rate-change period applies only to batch managers.
    pub fn set_interest_delegate(
        env: Env,
        owner: Address,
        trove_id: u32,
        delegate: Address,
        minimum_rate: i128,
        maximum_rate: i128,
        minimum_change_period: u64,
    ) -> Result<(), Error> {
        owner.require_auth();
        if validation::shutdown(&env)? {
            return Err(Error::ProtocolShutdown);
        }
        let roles = storage::roles(&env)?;
        let trove = TroveManagerClient::new(&env, &roles.trove_manager).trove(&trove_id);
        if trove.status != TroveStatus::Active || trove.batch_manager.is_some() {
            return Err(Error::TroveNotActive);
        }
        if TroveNftClient::new(&env, &roles.trove_nft).owner_of(&trove_id) != owner {
            return Err(Error::NotTroveOwner);
        }
        let parameters = validation::parameters(&env)?;
        if minimum_rate > maximum_rate
            || minimum_rate < parameters.minimum_annual_interest_rate
            || maximum_rate > parameters.maximum_annual_interest_rate
            || delegate == owner
        {
            return Err(Error::DelegateRangeInvalid);
        }
        let value = InterestDelegate {
            account: delegate,
            minimum_rate,
            maximum_rate,
            minimum_change_period,
        };
        storage::set_delegate(&env, trove_id, Some(value.clone()));
        DelegateChanged {
            trove_id,
            delegate: Some(value),
        }
        .publish(&env);
        ttl::extend_instance(&env);
        Ok(())
    }

    pub fn remove_interest_delegate(env: Env, owner: Address, trove_id: u32) -> Result<(), Error> {
        owner.require_auth();
        let roles = storage::roles(&env)?;
        if TroveNftClient::new(&env, &roles.trove_nft).owner_of(&trove_id) != owner {
            return Err(Error::NotTroveOwner);
        }
        storage::set_delegate(&env, trove_id, None);
        DelegateChanged {
            trove_id,
            delegate: None,
        }
        .publish(&env);
        ttl::extend_instance(&env);
        Ok(())
    }

    pub fn register_batch_manager(
        env: Env,
        manager: Address,
        minimum_rate: i128,
        maximum_rate: i128,
        minimum_change_period: u64,
        annual_rate: i128,
        annual_management_fee: i128,
    ) -> Result<(), Error> {
        manager.require_auth();
        if validation::shutdown(&env)? {
            return Err(Error::ProtocolShutdown);
        }
        if storage::batch_manager(&env, &manager).is_some() {
            return Err(Error::BatchManagerAlreadyRegistered);
        }
        let parameters = validation::parameters(&env)?;
        if minimum_rate > maximum_rate
            || minimum_rate < parameters.minimum_annual_interest_rate
            || maximum_rate > parameters.maximum_annual_interest_rate
            || annual_rate < minimum_rate
            || annual_rate > maximum_rate
            || minimum_change_period < parameters.minimum_rate_change_period
            || annual_management_fee < 0
            || annual_management_fee > parameters.maximum_annual_batch_fee
        {
            return Err(Error::DelegateRangeInvalid);
        }
        let configuration = InterestBatchManager {
            manager: manager.clone(),
            minimum_rate,
            maximum_rate,
            minimum_change_period,
        };
        storage::set_batch_manager(&env, &configuration);
        TroveManagerClient::new(&env, &storage::roles(&env)?.trove_manager).register_batch(
            &env.current_contract_address(),
            &manager,
            &annual_rate,
            &annual_management_fee,
        );
        BatchManagerRegistered {
            manager,
            configuration,
        }
        .publish(&env);
        ttl::extend_instance(&env);
        Ok(())
    }

    pub fn set_batch_parameters(
        env: Env,
        request: BatchUpdateRequest,
    ) -> Result<protocol_shared::troves::Batch, Error> {
        request.manager.require_auth();
        if validation::shutdown(&env)? {
            return Err(Error::ProtocolShutdown);
        }
        let configuration = storage::batch_manager(&env, &request.manager)
            .ok_or(Error::BatchManagerNotRegistered)?;
        let parameters = validation::parameters(&env)?;
        let roles = storage::roles(&env)?;
        let trove_manager = TroveManagerClient::new(&env, &roles.trove_manager);
        let latest = trove_manager.latest_batch(&request.manager);
        if request.annual_interest_rate < configuration.minimum_rate
            || request.annual_interest_rate > configuration.maximum_rate
            || request.annual_management_fee < 0
            || request.annual_management_fee > parameters.maximum_annual_batch_fee
        {
            return Err(Error::InvalidInterestRate);
        }
        if request.annual_management_fee > latest.batch.annual_management_fee {
            return Err(Error::BatchFeeCanOnlyDecrease);
        }
        if request.annual_interest_rate != latest.batch.annual_interest_rate {
            let executable_at = latest
                .batch
                .last_rate_change_at
                .checked_add(configuration.minimum_change_period)
                .ok_or(Error::ArithmeticOverflow)?;
            if env.ledger().timestamp() < executable_at {
                return Err(Error::RateChangeTooSoon);
            }
        }
        let mut change = TroveChange::zero();
        change.accrued_batch_management_fee = latest.accrued_management_fee;
        change.old_weighted_recorded_debt = latest.weighted_recorded_debt;
        change.new_weighted_recorded_debt = validation::weighted(
            latest.debt_without_redistribution,
            request.annual_interest_rate,
        )?;
        change.old_weighted_batch_fee = latest.weighted_management_fee;
        change.new_weighted_batch_fee = validation::weighted(
            latest.debt_without_redistribution,
            request.annual_management_fee,
        )?;
        let rate_changed = request.annual_interest_rate != latest.batch.annual_interest_rate;
        let within_cooldown = env.ledger().timestamp()
            < latest
                .batch
                .last_rate_change_at
                .checked_add(parameters.rate_change_cooldown)
                .ok_or(Error::ArithmeticOverflow)?;
        let upfront_fee = if rate_changed && within_cooldown {
            validation::quote_upfront_fee(
                &env,
                latest.debt_without_redistribution,
                &change,
                &parameters,
            )?
        } else {
            0
        };
        validation::require_fee(upfront_fee, request.maximum_upfront_fee)?;
        if upfront_fee > 0 {
            let price = validation::price(&env)?;
            validation::require_trove_ratio(
                &env,
                latest.batch.collateral,
                latest
                    .debt_without_redistribution
                    .checked_add(upfront_fee)
                    .ok_or(Error::ArithmeticOverflow)?,
                price,
                validation::required_ratio(&parameters, true)?,
            )?;
            validation::require_system_ratio(
                &env,
                0,
                0,
                upfront_fee,
                0,
                price,
                parameters.critical_collateral_ratio,
            )?;
        }
        let result = trove_manager.set_batch_parameters(
            &env.current_contract_address(),
            &request.manager,
            &request.annual_interest_rate,
            &request.annual_management_fee,
            &upfront_fee,
            &request.ordering_hints,
        );
        BatchParametersUpdated {
            manager: request.manager,
            batch: result.clone(),
            upfront_fee,
        }
        .publish(&env);
        ttl::extend_instance(&env);
        Ok(result)
    }

    pub fn switch_batch(
        env: Env,
        request: BatchSwitchRequest,
    ) -> Result<protocol_shared::troves::Trove, Error> {
        request.owner.require_auth();
        let roles = storage::roles(&env)?;
        let trove_manager = TroveManagerClient::new(&env, &roles.trove_manager);
        let latest = trove_manager.latest_trove(&request.trove_id);
        if latest.trove.status != TroveStatus::Active {
            return Err(Error::TroveNotActive);
        }
        if latest.trove.batch_manager == request.new_batch_manager {
            return Err(Error::InvalidBatchManager);
        }
        if TroveNftClient::new(&env, &roles.trove_nft).owner_of(&request.trove_id) != request.owner
        {
            return Err(Error::NotTroveOwner);
        }
        if validation::shutdown(&env)? {
            return Err(Error::ProtocolShutdown);
        }
        let parameters = validation::parameters(&env)?;
        let (old_rate, last_rate_change_at) = match &latest.trove.batch_manager {
            Some(manager) => {
                let batch = trove_manager.latest_batch(manager).batch;
                (
                    batch.annual_interest_rate,
                    latest
                        .trove
                        .last_rate_change_at
                        .max(batch.last_rate_change_at),
                )
            }
            None => (
                latest.trove.annual_interest_rate,
                latest.trove.last_rate_change_at,
            ),
        };
        let new_rate = match &request.new_batch_manager {
            Some(manager) => {
                if storage::batch_manager(&env, manager).is_none() {
                    return Err(Error::BatchManagerNotRegistered);
                }
                trove_manager
                    .latest_batch(manager)
                    .batch
                    .annual_interest_rate
            }
            None => {
                validation::require_rate(request.individual_interest_rate, &parameters)?;
                request.individual_interest_rate
            }
        };
        let mut change = TroveChange::zero();
        change.redist_debt_gain = latest.redistributed_debt_gain;

        if let Some(old_manager) = &latest.trove.batch_manager {
            let old_batch = trove_manager.latest_batch(old_manager);
            let trove_batch_debt = latest
                .entire_debt
                .checked_sub(latest.redistributed_debt_gain)
                .ok_or(Error::ArithmeticOverflow)?;
            let remaining_old_batch_debt = old_batch
                .debt_without_redistribution
                .checked_sub(trove_batch_debt)
                .ok_or(Error::ArithmeticOverflow)?;
            change.accrued_batch_management_fee = old_batch.accrued_management_fee;
            change.old_weighted_recorded_debt = old_batch.weighted_recorded_debt;
            change.new_weighted_recorded_debt = validation::weighted(
                remaining_old_batch_debt,
                old_batch.batch.annual_interest_rate,
            )?;
            change.old_weighted_batch_fee = old_batch.weighted_management_fee;
            change.new_weighted_batch_fee = validation::weighted(
                remaining_old_batch_debt,
                old_batch.batch.annual_management_fee,
            )?;
        } else {
            change.old_weighted_recorded_debt = latest.weighted_recorded_debt;
        }

        if let Some(new_manager) = &request.new_batch_manager {
            let new_batch = trove_manager.latest_batch(new_manager);
            let new_batch_debt = new_batch
                .debt_without_redistribution
                .checked_add(latest.entire_debt)
                .ok_or(Error::ArithmeticOverflow)?;
            change.accrued_batch_management_fee = change
                .accrued_batch_management_fee
                .checked_add(new_batch.accrued_management_fee)
                .ok_or(Error::ArithmeticOverflow)?;
            change.old_weighted_recorded_debt = change
                .old_weighted_recorded_debt
                .checked_add(new_batch.weighted_recorded_debt)
                .ok_or(Error::ArithmeticOverflow)?;
            change.new_weighted_recorded_debt = change
                .new_weighted_recorded_debt
                .checked_add(validation::weighted(new_batch_debt, new_rate)?)
                .ok_or(Error::ArithmeticOverflow)?;
            change.old_weighted_batch_fee = change
                .old_weighted_batch_fee
                .checked_add(new_batch.weighted_management_fee)
                .ok_or(Error::ArithmeticOverflow)?;
            change.new_weighted_batch_fee = change
                .new_weighted_batch_fee
                .checked_add(validation::weighted(
                    new_batch_debt,
                    new_batch.batch.annual_management_fee,
                )?)
                .ok_or(Error::ArithmeticOverflow)?;
        } else {
            change.new_weighted_recorded_debt = change
                .new_weighted_recorded_debt
                .checked_add(validation::weighted(latest.entire_debt, new_rate)?)
                .ok_or(Error::ArithmeticOverflow)?;
        }
        let within_cooldown = env.ledger().timestamp()
            < last_rate_change_at
                .checked_add(parameters.rate_change_cooldown)
                .ok_or(Error::ArithmeticOverflow)?;
        let fee_required =
            request.new_batch_manager.is_some() || (old_rate != new_rate && within_cooldown);
        let upfront_fee = if fee_required {
            validation::quote_upfront_fee(&env, latest.entire_debt, &change, &parameters)?
        } else {
            0
        };
        validation::require_fee(upfront_fee, request.maximum_upfront_fee)?;
        if upfront_fee > 0 {
            let price = validation::price(&env)?;
            validation::require_trove_ratio(
                &env,
                latest.entire_collateral,
                latest
                    .entire_debt
                    .checked_add(upfront_fee)
                    .ok_or(Error::ArithmeticOverflow)?,
                price,
                validation::required_ratio(&parameters, request.new_batch_manager.is_some())?,
            )?;
            validation::require_system_ratio(
                &env,
                0,
                0,
                upfront_fee,
                0,
                price,
                parameters.critical_collateral_ratio,
            )?;
        }
        let trove = trove_manager.switch_batch(
            &env.current_contract_address(),
            &request.trove_id,
            &request.new_batch_manager,
            &request.individual_interest_rate,
            &upfront_fee,
            &request.ordering_hint,
        );
        BatchMembershipChanged {
            trove_id: request.trove_id,
            initiator: request.owner,
            old_manager: latest.trove.batch_manager,
            new_manager: request.new_batch_manager,
            upfront_fee,
        }
        .publish(&env);
        storage::set_delegate(&env, request.trove_id, None);
        ttl::extend_instance(&env);
        Ok(trove)
    }

    pub fn kick_from_batch(
        env: Env,
        caller: Address,
        trove_id: u32,
        ordering_hint: OrderingHint,
    ) -> Result<protocol_shared::troves::Trove, Error> {
        caller.require_auth();
        if validation::shutdown(&env)? {
            return Err(Error::ProtocolShutdown);
        }
        let roles = storage::roles(&env)?;
        let trove_manager = TroveManagerClient::new(&env, &roles.trove_manager);
        let latest = trove_manager.latest_trove(&trove_id);
        if !matches!(
            latest.trove.status,
            TroveStatus::Active | TroveStatus::Zombie
        ) {
            return Err(Error::TroveNotActive);
        }
        let manager = latest
            .trove
            .batch_manager
            .ok_or(Error::InvalidBatchManager)?;
        if !trove_manager.batch_can_be_kicked(&manager) {
            return Err(Error::BatchShareRatioNotExceeded);
        }
        let rate = trove_manager
            .latest_batch(&manager)
            .batch
            .annual_interest_rate;
        let trove = trove_manager.switch_batch(
            &env.current_contract_address(),
            &trove_id,
            &None,
            &rate,
            &0_i128,
            &ordering_hint,
        );
        BatchMembershipChanged {
            trove_id,
            initiator: caller,
            old_manager: Some(manager),
            new_manager: None,
            upfront_fee: 0,
        }
        .publish(&env);
        ttl::extend_instance(&env);
        Ok(trove)
    }
}
