use super::*;
use protocol_shared::{math::ONE_YEAR_SECONDS, troves::MAX_ANNUAL_INTEREST_RATE};

const MIN_RATE: i128 = RATE_SCALE / 200;

pub(super) fn setup_launch_rates() -> Fixture {
    let fixture = setup_with_price_feed_and_snapshots(true, true, false, false);
    let branch = BranchManagerClient::new(&fixture.env, &fixture.branch_manager);
    let mut parameters = branch.risk_parameters();
    parameters.minimum_annual_interest_rate = MIN_RATE;
    parameters.maximum_annual_interest_rate = MAX_ANNUAL_INTEREST_RATE;
    parameters.minimum_rate_change_period = 3_600;
    parameters.rate_change_cooldown = 7 * 24 * 60 * 60;
    parameters.minimum_debt = 300 * UNIT;
    parameters.debt_cap = 5_000 * UNIT;

    fixture.env.set_auths(&[]);
    assert!(branch
        .try_propose_risk_parameters(&fixture.admin, &parameters)
        .is_err());
    let proposal = MockAuthInvoke {
        contract: &fixture.branch_manager,
        fn_name: "propose_risk_parameters",
        args: (&fixture.admin, parameters.clone()).into_val(&fixture.env),
        sub_invokes: &[],
    };
    branch
        .mock_auths(&[MockAuth {
            address: &fixture.admin,
            invoke: &proposal,
        }])
        .propose_risk_parameters(&fixture.admin, &parameters);
    let deadline = branch.pending_risk_parameters().unwrap().executable_at;
    assert_eq!(
        deadline - fixture.env.ledger().timestamp(),
        7 * 24 * 60 * 60
    );
    assert!(branch.try_execute_risk_parameters().is_err());
    fixture.env.ledger().set_timestamp(deadline);
    fixture.env.set_auths(&[]);
    assert_eq!(branch.execute_risk_parameters(), parameters);
    fixture
}

#[test]
fn borrower_selects_ebisu_rate_endpoints_with_exact_wallet_auth() {
    let fixture = setup_launch_rates();
    let owner = Address::generate(&fixture.env);
    let other = Address::generate(&fixture.env);
    mint_collateral(&fixture, &owner, 100 * UNIT);
    mint_collateral(&fixture, &other, 100 * UNIT);
    let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    let tm = TroveManagerClient::new(&fixture.env, &fixture.trove_manager);
    let sorted = SortedTrovesClient::new(&fixture.env, &fixture.sorted_troves);
    let request = open_request(
        &owner,
        100 * UNIT,
        300 * UNIT,
        MAX_ANNUAL_INTEREST_RATE,
        empty_hint(),
    );
    fixture.env.set_auths(&[]);
    assert!(bo.try_open_trove(&request).is_err());
    let high = auth::open_with_exact_wallet_auth(&fixture, &owner, &request);
    assert_eq!(high.annual_interest_rate, MAX_ANNUAL_INTEREST_RATE);
    let low = auth::open_with_exact_wallet_auth(
        &fixture,
        &other,
        &open_request(
            &other,
            100 * UNIT,
            300 * UNIT,
            MIN_RATE,
            OrderingHint {
                previous_id: None,
                next_id: Some(high.id),
            },
        ),
    );
    assert_eq!(low.annual_interest_rate, MIN_RATE);
    assert_eq!(sorted.head(), Some(low.id));
    assert_eq!(sorted.tail(), Some(high.id));

    let mut adjustment = BorrowerAdjustTroveRequest {
        caller: owner.clone(),
        trove_id: high.id,
        adjustment: Adjustment {
            collateral_deposit: 0,
            collateral_withdrawal: 0,
            debt_increase: 0,
            debt_repayment: 0,
        },
        new_annual_rate: Some(MIN_RATE),
        maximum_upfront_fee: 100 * UNIT,
        ordering_hint: OrderingHint {
            previous_id: None,
            next_id: Some(low.id),
        },
    };
    fixture.env.set_auths(&[]);
    assert!(bo.try_adjust_trove(&adjustment).is_err());

    for rate in [MIN_RATE - 1, MAX_ANNUAL_INTEREST_RATE + 1, MIN_RATE] {
        adjustment.new_annual_rate = Some(rate);
        let invoke = MockAuthInvoke {
            contract: &fixture.borrower_operations,
            fn_name: "adjust_trove",
            args: (adjustment.clone(),).into_val(&fixture.env),
            sub_invokes: &[],
        };
        let auth = [MockAuth {
            address: &owner,
            invoke: &invoke,
        }];
        fixture.env.cost_estimate().budget().reset_unlimited();
        if rate == MIN_RATE {
            bo.mock_auths(&auth).adjust_trove(&adjustment);
        } else {
            assert_eq!(
                bo.mock_auths(&auth).try_adjust_trove(&adjustment),
                Err(Ok(Error::InvalidInterestRate))
            );
            assert_eq!(tm.trove(&high.id), high);
        }
    }
    assert_eq!(sorted.head(), Some(high.id));
    assert_eq!(tm.trove(&high.id).annual_interest_rate, MIN_RATE);

    // The same owner can choose the upper endpoint again. Ordering and
    // aggregate debt must both follow that rate, not a fixed protocol rate.
    adjustment.new_annual_rate = Some(MAX_ANNUAL_INTEREST_RATE);
    adjustment.ordering_hint = OrderingHint {
        previous_id: Some(low.id),
        next_id: None,
    };
    let invoke = MockAuthInvoke {
        contract: &fixture.borrower_operations,
        fn_name: "adjust_trove",
        args: (adjustment.clone(),).into_val(&fixture.env),
        sub_invokes: &[],
    };
    let updated = bo
        .mock_auths(&[MockAuth {
            address: &owner,
            invoke: &invoke,
        }])
        .adjust_trove(&adjustment);
    assert_eq!(sorted.tail(), Some(high.id));
    fixture
        .env
        .ledger()
        .set_timestamp(fixture.env.ledger().timestamp() + 86_400);
    let expected =
        annual_interest_floor(&fixture.env, updated.debt, MAX_ANNUAL_INTEREST_RATE, 86_400)
            .unwrap();
    assert_eq!(tm.latest_trove(&high.id).accrued_interest, expected);
    assert!(expected > updated.debt / 365);
}

#[test]
fn batches_support_250_percent_interest_without_raising_management_fee_limits() {
    let fixture = setup_launch_rates();
    let manager = Address::generate(&fixture.env);
    let owner = Address::generate(&fixture.env);
    mint_collateral(&fixture, &owner, 100 * UNIT);
    let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    let tm = TroveManagerClient::new(&fixture.env, &fixture.trove_manager);
    let invoke = MockAuthInvoke {
        contract: &fixture.borrower_operations,
        fn_name: "register_batch_manager",
        args: (
            &manager,
            MIN_RATE,
            MAX_ANNUAL_INTEREST_RATE,
            3_600_u64,
            MAX_ANNUAL_INTEREST_RATE,
            RATE_SCALE / 10,
        )
            .into_val(&fixture.env),
        sub_invokes: &[],
    };
    fixture.env.set_auths(&[]);
    bo.mock_auths(&[MockAuth {
        address: &manager,
        invoke: &invoke,
    }])
    .register_batch_manager(
        &manager,
        &MIN_RATE,
        &MAX_ANNUAL_INTEREST_RATE,
        &3_600,
        &MAX_ANNUAL_INTEREST_RATE,
        &(RATE_SCALE / 10),
    );
    let mut request = open_request(
        &owner,
        100 * UNIT,
        300 * UNIT,
        MAX_ANNUAL_INTEREST_RATE,
        empty_hint(),
    );
    request.batch_manager = Some(manager.clone());
    let trove = auth::open_with_exact_wallet_auth(&fixture, &owner, &request);
    let original = tm.latest_batch(&manager);
    fixture
        .env
        .ledger()
        .set_timestamp(fixture.env.ledger().timestamp() + 86_400);
    let accrued = tm.latest_batch(&manager);
    assert_eq!(
        accrued.accrued_interest,
        annual_interest_floor(
            &fixture.env,
            original.batch.recorded_debt,
            MAX_ANNUAL_INTEREST_RATE,
            86_400
        )
        .unwrap()
    );
    assert!(accrued.accrued_management_fee > 0);

    for fee in [RATE_SCALE / 10 + 1, RATE_SCALE / 10] {
        let update = BatchUpdateRequest {
            manager: manager.clone(),
            annual_interest_rate: MAX_ANNUAL_INTEREST_RATE - 1,
            annual_management_fee: fee,
            maximum_upfront_fee: 100 * UNIT,
            ordering_hints: vec![&fixture.env, empty_hint()],
        };
        let invoke = MockAuthInvoke {
            contract: &fixture.borrower_operations,
            fn_name: "set_batch_parameters",
            args: (update.clone(),).into_val(&fixture.env),
            sub_invokes: &[],
        };
        let auth = [MockAuth {
            address: &manager,
            invoke: &invoke,
        }];
        fixture.env.cost_estimate().budget().reset_unlimited();
        if fee > RATE_SCALE / 10 {
            assert!(bo
                .mock_auths(&auth)
                .try_set_batch_parameters(&update)
                .is_err());
            assert_eq!(tm.latest_batch(&manager), accrued);
        } else {
            let batch = bo.mock_auths(&auth).set_batch_parameters(&update);
            assert_eq!(batch.annual_interest_rate, MAX_ANNUAL_INTEREST_RATE - 1);
        }
    }
    let leave = BatchSwitchRequest {
        owner: owner.clone(),
        trove_id: trove.id,
        new_batch_manager: None,
        individual_interest_rate: MAX_ANNUAL_INTEREST_RATE,
        maximum_upfront_fee: 100 * UNIT,
        ordering_hint: empty_hint(),
    };
    let invoke = MockAuthInvoke {
        contract: &fixture.borrower_operations,
        fn_name: "switch_batch",
        args: (leave.clone(),).into_val(&fixture.env),
        sub_invokes: &[],
    };
    fixture.env.cost_estimate().budget().reset_unlimited();
    let individual = bo
        .mock_auths(&[MockAuth {
            address: &owner,
            invoke: &invoke,
        }])
        .switch_batch(&leave);
    assert_eq!(individual.batch_manager, None);
    assert_eq!(individual.annual_interest_rate, MAX_ANNUAL_INTEREST_RATE);
}

#[test]
fn high_interest_arithmetic_uses_checked_weighted_debt() {
    let env = Env::default();
    assert_eq!(
        annual_interest_floor(
            &env,
            5_000 * UNIT,
            MAX_ANNUAL_INTEREST_RATE,
            ONE_YEAR_SECONDS
        ),
        Ok(12_500 * UNIT)
    );
    let largest = i128::MAX / MAX_ANNUAL_INTEREST_RATE;
    assert_eq!(
        validation::weighted(largest, MAX_ANNUAL_INTEREST_RATE),
        Ok(largest * MAX_ANNUAL_INTEREST_RATE)
    );
    assert_eq!(
        validation::weighted(largest + 1, MAX_ANNUAL_INTEREST_RATE),
        Err(Error::ArithmeticOverflow)
    );
}

#[test]
fn risk_updates_reject_rates_above_250_percent_and_keep_fee_limits() {
    let fixture = setup_launch_rates();
    let branch = BranchManagerClient::new(&fixture.env, &fixture.branch_manager);
    let original = branch.risk_parameters();
    for index in 0..3 {
        let mut invalid = original.clone();
        match index {
            0 => invalid.maximum_annual_interest_rate = MAX_ANNUAL_INTEREST_RATE + 1,
            1 => invalid.minimum_annual_interest_rate = MAX_ANNUAL_INTEREST_RATE + 1,
            _ => invalid.maximum_annual_batch_fee = RATE_SCALE + 1,
        }
        let invoke = MockAuthInvoke {
            contract: &fixture.branch_manager,
            fn_name: "propose_risk_parameters",
            args: (&fixture.admin, invalid.clone()).into_val(&fixture.env),
            sub_invokes: &[],
        };
        assert_eq!(
            branch
                .mock_auths(&[MockAuth {
                    address: &fixture.admin,
                    invoke: &invoke,
                }])
                .try_propose_risk_parameters(&fixture.admin, &invalid),
            Err(Ok(branch_manager::Error::InvalidRiskParameters))
        );
        assert_eq!(branch.risk_parameters(), original);
        assert_eq!(branch.pending_risk_parameters(), None);
    }
}
