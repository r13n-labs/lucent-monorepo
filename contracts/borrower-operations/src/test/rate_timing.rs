use super::*;

const HOUR: u64 = 3_600;
const WEEK: u64 = 7 * 24 * HOUR;

fn with_wallet_auth<T>(
    fixture: &Fixture,
    signer: &Address,
    function: &str,
    args: soroban_sdk::Vec<soroban_sdk::Val>,
    action: impl FnOnce() -> T,
) -> T {
    fixture.env.set_auths(&[]);
    fixture.env.mock_auths(&[MockAuth {
        address: signer,
        invoke: &MockAuthInvoke {
            contract: &fixture.borrower_operations,
            fn_name: function,
            args,
            sub_invokes: &[],
        },
    }]);
    fixture.env.cost_estimate().budget().reset_unlimited();
    let result = action();
    fixture.env.set_auths(&[]);
    result
}

fn rate_adjustment(caller: &Address, trove_id: u32, rate: i128) -> BorrowerAdjustTroveRequest {
    BorrowerAdjustTroveRequest {
        caller: caller.clone(),
        trove_id,
        adjustment: Adjustment {
            collateral_deposit: 0,
            collateral_withdrawal: 0,
            debt_increase: 0,
            debt_repayment: 0,
        },
        new_annual_rate: Some(rate),
        maximum_upfront_fee: 100 * UNIT,
        ordering_hint: empty_hint(),
    }
}

fn open_individual(fixture: &Fixture, owner: &Address) -> protocol_shared::troves::Trove {
    mint_collateral(fixture, owner, 100 * UNIT);
    auth::open_with_exact_wallet_auth(
        fixture,
        owner,
        &open_request(owner, 100 * UNIT, 300 * UNIT, RATE_SCALE / 20, empty_hint()),
    )
}

#[test]
fn individual_delegate_interval_is_owner_selected_and_still_enforced() {
    let fixture = interest_rates::setup_launch_rates();
    let owner = Address::generate(&fixture.env);
    let delegate = Address::generate(&fixture.env);
    let stranger = Address::generate(&fixture.env);
    let trove = open_individual(&fixture, &owner);
    let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    let tm = TroveManagerClient::new(&fixture.env, &fixture.trove_manager);
    let min_rate = RATE_SCALE * 3 / 100;
    let max_rate = RATE_SCALE / 10;

    assert!(bo
        .try_set_interest_delegate(&owner, &trove.id, &delegate, &min_rate, &max_rate, &0)
        .is_err());
    assert_eq!(
        with_wallet_auth(
            &fixture,
            &stranger,
            "set_interest_delegate",
            (&stranger, trove.id, &delegate, min_rate, max_rate, 0_u64).into_val(&fixture.env),
            || bo.try_set_interest_delegate(
                &stranger, &trove.id, &delegate, &min_rate, &max_rate, &0
            ),
        ),
        Err(Ok(Error::NotTroveOwner))
    );
    assert_eq!(bo.interest_delegate(&trove.id), None);

    // A zero owner-selected interval is valid even with a one-hour batch floor.
    with_wallet_auth(
        &fixture,
        &owner,
        "set_interest_delegate",
        (&owner, trove.id, &delegate, min_rate, max_rate, 0_u64).into_val(&fixture.env),
        || bo.set_interest_delegate(&owner, &trove.id, &delegate, &min_rate, &max_rate, &0),
    );
    assert_eq!(
        bo.interest_delegate(&trove.id)
            .unwrap()
            .minimum_change_period,
        0
    );
    let adjustment = rate_adjustment(&delegate, trove.id, RATE_SCALE * 6 / 100);
    assert!(bo.try_adjust_trove(&adjustment).is_err());
    let updated = with_wallet_auth(
        &fixture,
        &delegate,
        "adjust_trove",
        (adjustment.clone(),).into_val(&fixture.env),
        || bo.adjust_trove(&adjustment),
    );
    assert_eq!(updated.annual_interest_rate, RATE_SCALE * 6 / 100);
    assert_eq!(updated.last_rate_change_at, trove.last_rate_change_at);

    with_wallet_auth(
        &fixture,
        &owner,
        "set_interest_delegate",
        (&owner, trove.id, &delegate, min_rate, max_rate, 30_u64).into_val(&fixture.env),
        || bo.set_interest_delegate(&owner, &trove.id, &delegate, &min_rate, &max_rate, &30),
    );
    assert_eq!(
        bo.interest_delegate(&trove.id)
            .unwrap()
            .minimum_change_period,
        30
    );

    for (caller, rate, error) in [
        (
            &stranger,
            RATE_SCALE * 7 / 100,
            Error::UnauthorizedInterestManager,
        ),
        (&delegate, max_rate + 1, Error::InvalidInterestRate),
    ] {
        let invalid = rate_adjustment(caller, trove.id, rate);
        assert_eq!(
            with_wallet_auth(
                &fixture,
                caller,
                "adjust_trove",
                (invalid.clone(),).into_val(&fixture.env),
                || bo.try_adjust_trove(&invalid),
            ),
            Err(Ok(error))
        );
        assert_eq!(tm.trove(&trove.id), updated);
    }

    let adjustment = rate_adjustment(&delegate, trove.id, RATE_SCALE * 7 / 100);
    fixture
        .env
        .ledger()
        .set_timestamp(updated.last_rate_change_at + 29);
    assert_eq!(
        with_wallet_auth(
            &fixture,
            &delegate,
            "adjust_trove",
            (adjustment.clone(),).into_val(&fixture.env),
            || bo.try_adjust_trove(&adjustment),
        ),
        Err(Ok(Error::RateChangeTooSoon))
    );
    assert_eq!(tm.trove(&trove.id), updated);
    fixture
        .env
        .ledger()
        .set_timestamp(updated.last_rate_change_at + 30);
    with_wallet_auth(
        &fixture,
        &delegate,
        "adjust_trove",
        (adjustment.clone(),).into_val(&fixture.env),
        || bo.adjust_trove(&adjustment),
    );

    // The owner can act immediately without the delegate's interval restriction.
    let owner_adjustment = rate_adjustment(&owner, trove.id, RATE_SCALE * 8 / 100);
    let final_trove = with_wallet_auth(
        &fixture,
        &owner,
        "adjust_trove",
        (owner_adjustment.clone(),).into_val(&fixture.env),
        || bo.adjust_trove(&owner_adjustment),
    );
    assert_eq!(final_trove.annual_interest_rate, RATE_SCALE * 8 / 100);
}

#[test]
fn batch_floor_and_one_hour_deadline_remain_enforced() {
    let fixture = interest_rates::setup_launch_rates();
    let manager = Address::generate(&fixture.env);
    let owner = Address::generate(&fixture.env);
    let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    let tm = TroveManagerClient::new(&fixture.env, &fixture.trove_manager);
    let min_rate = RATE_SCALE / 100;
    let max_rate = RATE_SCALE / 10;
    let initial_rate = RATE_SCALE / 20;
    assert!(bo
        .try_register_batch_manager(&manager, &min_rate, &max_rate, &HOUR, &initial_rate, &0)
        .is_err());
    assert_eq!(
        with_wallet_auth(
            &fixture,
            &manager,
            "register_batch_manager",
            (&manager, min_rate, max_rate, HOUR - 1, initial_rate, 0_i128).into_val(&fixture.env),
            || bo.try_register_batch_manager(
                &manager,
                &min_rate,
                &max_rate,
                &(HOUR - 1),
                &initial_rate,
                &0
            ),
        ),
        Err(Ok(Error::DelegateRangeInvalid))
    );
    with_wallet_auth(
        &fixture,
        &manager,
        "register_batch_manager",
        (&manager, min_rate, max_rate, HOUR, initial_rate, 0_i128).into_val(&fixture.env),
        || bo.register_batch_manager(&manager, &min_rate, &max_rate, &HOUR, &initial_rate, &0),
    );
    mint_collateral(&fixture, &owner, 100 * UNIT);
    let mut request = open_request(&owner, 100 * UNIT, 300 * UNIT, initial_rate, empty_hint());
    request.batch_manager = Some(manager.clone());
    auth::open_with_exact_wallet_auth(&fixture, &owner, &request);
    let original = tm.latest_batch(&manager).batch;
    let mut update = BatchUpdateRequest {
        manager: manager.clone(),
        annual_interest_rate: RATE_SCALE * 6 / 100,
        annual_management_fee: 0,
        maximum_upfront_fee: 100 * UNIT,
        ordering_hints: vec![&fixture.env, empty_hint()],
    };
    assert!(bo.try_set_batch_parameters(&update).is_err());
    fixture
        .env
        .ledger()
        .set_timestamp(original.last_rate_change_at + HOUR - 1);
    assert_eq!(
        with_wallet_auth(
            &fixture,
            &manager,
            "set_batch_parameters",
            (update.clone(),).into_val(&fixture.env),
            || bo.try_set_batch_parameters(&update),
        ),
        Err(Ok(Error::RateChangeTooSoon))
    );
    assert_eq!(tm.latest_batch(&manager).batch, original);
    fixture
        .env
        .ledger()
        .set_timestamp(original.last_rate_change_at + HOUR);
    update.maximum_upfront_fee = 0;
    assert_eq!(
        with_wallet_auth(
            &fixture,
            &manager,
            "set_batch_parameters",
            (update.clone(),).into_val(&fixture.env),
            || bo.try_set_batch_parameters(&update),
        ),
        Err(Ok(Error::UpfrontFeeTooHigh))
    );
    let before = tm.latest_batch(&manager).debt_without_redistribution;
    update.maximum_upfront_fee = 100 * UNIT;
    let batch = with_wallet_auth(
        &fixture,
        &manager,
        "set_batch_parameters",
        (update.clone(),).into_val(&fixture.env),
        || bo.set_batch_parameters(&update),
    );
    assert_eq!(batch.annual_interest_rate, update.annual_interest_rate);
    assert!(batch.recorded_debt > before);
    assert_eq!(
        batch.last_rate_change_at,
        original.last_rate_change_at + HOUR
    );
}

#[test]
fn seven_day_fee_window_allows_paid_changes_and_expires_at_the_deadline() {
    for elapsed in [2 * 24 * HOUR, WEEK - 1, WEEK] {
        let fixture = interest_rates::setup_launch_rates();
        let owner = Address::generate(&fixture.env);
        let trove = open_individual(&fixture, &owner);
        let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
        let tm = TroveManagerClient::new(&fixture.env, &fixture.trove_manager);
        fixture
            .env
            .ledger()
            .set_timestamp(trove.last_rate_change_at + elapsed);
        let before = tm.latest_trove(&trove.id).entire_debt;
        let mut adjustment = rate_adjustment(&owner, trove.id, RATE_SCALE * 6 / 100);
        adjustment.maximum_upfront_fee = 0;
        if elapsed < WEEK {
            assert_eq!(
                with_wallet_auth(
                    &fixture,
                    &owner,
                    "adjust_trove",
                    (adjustment.clone(),).into_val(&fixture.env),
                    || bo.try_adjust_trove(&adjustment),
                ),
                Err(Ok(Error::UpfrontFeeTooHigh))
            );
            assert_eq!(tm.trove(&trove.id), trove);
            adjustment.maximum_upfront_fee = 100 * UNIT;
        }
        let updated = with_wallet_auth(
            &fixture,
            &owner,
            "adjust_trove",
            (adjustment.clone(),).into_val(&fixture.env),
            || bo.adjust_trove(&adjustment),
        );
        if elapsed < WEEK {
            assert!(updated.debt > before);
        } else {
            assert_eq!(updated.debt, before);
        }
        assert_eq!(
            updated.last_rate_change_at,
            trove.last_rate_change_at + elapsed
        );

        fixture
            .env
            .ledger()
            .set_timestamp(updated.last_rate_change_at + 1);
        adjustment.new_annual_rate = Some(RATE_SCALE * 7 / 100);
        adjustment.maximum_upfront_fee = 0;
        assert_eq!(
            with_wallet_auth(
                &fixture,
                &owner,
                "adjust_trove",
                (adjustment.clone(),).into_val(&fixture.env),
                || bo.try_adjust_trove(&adjustment),
            ),
            Err(Ok(Error::UpfrontFeeTooHigh))
        );
        assert_eq!(tm.trove(&trove.id), updated);
    }
}
