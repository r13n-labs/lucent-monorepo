use super::*;

fn reset_budget(fixture: &Fixture) {
    fixture.env.cost_estimate().budget().reset_unlimited();
}

#[test]
fn public_tcr_shutdown_requires_no_caller_authorization() {
    let fixture = setup();
    let owner = Address::generate(&fixture.env);
    mint_collateral(&fixture, &owner, 20 * UNIT);
    BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations).open_trove(
        &open_request(
            &owner,
            20 * UNIT,
            1_000 * UNIT,
            RATE_SCALE / 20,
            empty_hint(),
        ),
    );
    let branch = BranchManagerClient::new(&fixture.env, &fixture.branch_manager);

    fixture.env.set_auths(&[]);
    assert_eq!(
        branch.try_shutdown(),
        Err(Ok(branch_manager::Error::ShutdownThresholdNotReached))
    );
    assert_eq!(branch.shutdown_time(), 0);

    fixture.env.mock_all_auths();
    XlmUsdTestOracleClient::new(&fixture.env, &fixture.price_feed)
        .set_price(&fixture.admin, &(49 * PRICE_SCALE));
    fixture.env.set_auths(&[]);
    reset_budget(&fixture);

    let shutdown_at = branch.shutdown();
    assert_eq!(shutdown_at, fixture.env.ledger().timestamp());
    assert_eq!(branch.shutdown_time(), shutdown_at);
    assert_eq!(
        branch.shutdown_price(),
        XlmUsdTestOracleClient::new(&fixture.env, &fixture.price_feed)
            .last_good_price()
            .price
    );
    assert!(fixture.env.auths().is_empty());
}

#[test]
fn only_registered_price_feed_contract_can_report_terminal_failure() {
    let fixture = setup_with_options(true, true);
    let branch = BranchManagerClient::new(&fixture.env, &fixture.branch_manager);
    let oracle = XlmUsdTestOracleClient::new(&fixture.env, &fixture.price_feed);
    let wrong_price_feed = fixture.env.register(EmptyContract, ());

    fixture.env.set_auths(&[]);
    assert_eq!(
        branch.try_shutdown_from_price_feed_failure(&wrong_price_feed, &(100 * PRICE_SCALE)),
        Err(Ok(branch_manager::Error::UnauthorizedPriceFeed))
    );
    assert!(branch
        .try_shutdown_from_price_feed_failure(&fixture.price_feed, &(100 * PRICE_SCALE))
        .is_err());
    assert_eq!(branch.shutdown_time(), 0);
    reset_budget(&fixture);
    let shutdown_at = BorrowerProxyClient::new(&fixture.env, &fixture.admin)
        .simulate_price_feed_failure(&fixture.price_feed, &fixture.branch_manager);

    assert_eq!(shutdown_at, fixture.env.ledger().timestamp());
    assert_eq!(branch.shutdown_time(), shutdown_at);
    assert_eq!(branch.shutdown_price(), oracle.last_good_price().price);
    assert_eq!(branch.version(), 1);
    assert_eq!(oracle.version(), 1);
    assert!(fixture.env.auths().is_empty());

    // The price-feed callback is idempotent, matching Ebisu's no-op behavior when
    // a failure is reported after the branch is already shut down.
    reset_budget(&fixture);
    assert_eq!(
        BorrowerProxyClient::new(&fixture.env, &fixture.admin)
            .simulate_price_feed_failure(&fixture.price_feed, &fixture.branch_manager),
        shutdown_at
    );
    assert_eq!(branch.shutdown_time(), shutdown_at);
    fixture.env.mock_all_auths();
    oracle.set_price(&fixture.admin, &(200 * PRICE_SCALE));
    fixture
        .env
        .ledger()
        .set_timestamp(shutdown_at + 31 * 24 * 60 * 60);
    fixture.env.set_auths(&[]);
    assert_eq!(branch.shutdown_price(), 100 * PRICE_SCALE);
    assert_eq!(oracle.price().price, 100 * PRICE_SCALE);
}

#[test]
fn shutdown_entrypoint_matrix_matches_ebisu_final_unwind_mode() {
    let fixture = setup();
    let owner = Address::generate(&fixture.env);
    let second_owner = Address::generate(&fixture.env);
    let batch_manager = Address::generate(&fixture.env);
    mint_collateral(&fixture, &owner, 25 * UNIT);
    mint_collateral(&fixture, &second_owner, 25 * UNIT);
    let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    assert_eq!(bo.version(), 1);
    assert_eq!(bo.storage_version(), 1);
    bo.register_batch_manager(
        &batch_manager,
        &(RATE_SCALE / 100),
        &(RATE_SCALE / 10),
        &60,
        &(RATE_SCALE / 20),
        &(RATE_SCALE / 100),
    );
    let first = bo.open_trove(&open_request(
        &owner,
        20 * UNIT,
        1_000 * UNIT,
        RATE_SCALE / 20,
        empty_hint(),
    ));
    reset_budget(&fixture);
    let second = bo.open_trove(&open_request(
        &second_owner,
        20 * UNIT,
        1_000 * UNIT,
        RATE_SCALE * 6 / 100,
        OrderingHint {
            previous_id: Some(first.id),
            next_id: None,
        },
    ));

    XlmUsdTestOracleClient::new(&fixture.env, &fixture.price_feed)
        .set_price(&fixture.admin, &(49 * PRICE_SCALE));
    reset_budget(&fixture);
    let branch = BranchManagerClient::new(&fixture.env, &fixture.branch_manager);
    branch.shutdown();
    branch.unpause_minting_debt(&fixture.admin);
    assert!(!branch.minting_debt_allowed());
    let manager = TroveManagerClient::new(&fixture.env, &fixture.trove_manager);
    let first_before = manager.latest_trove(&first.id);
    let second_before = manager.latest_trove(&second.id);
    let batch_before = manager.latest_batch(&batch_manager);
    let collateral = TokenClient::new(&fixture.env, &fixture.collateral);
    let star_usd = TokenClient::new(&fixture.env, &fixture.star_usd);
    let owner_collateral_before = collateral.balance(&owner);
    let owner_star_usd_before = star_usd.balance(&owner);
    let active_pool_collateral_before = collateral.balance(&fixture.active_pool);

    reset_budget(&fixture);
    assert_eq!(
        bo.try_open_trove(&open_request(
            &Address::generate(&fixture.env),
            20 * UNIT,
            1_000 * UNIT,
            RATE_SCALE * 7 / 100,
            empty_hint(),
        )),
        Err(Ok(Error::ProtocolShutdown))
    );
    assert_eq!(manager.active_count(), 2);
    for adjustment in [
        Adjustment {
            collateral_deposit: 5 * UNIT,
            collateral_withdrawal: 0,
            debt_increase: 0,
            debt_repayment: 0,
        },
        Adjustment {
            collateral_deposit: 0,
            collateral_withdrawal: UNIT,
            debt_increase: 0,
            debt_repayment: 0,
        },
        Adjustment {
            collateral_deposit: 0,
            collateral_withdrawal: 0,
            debt_increase: UNIT,
            debt_repayment: 0,
        },
        Adjustment {
            collateral_deposit: 0,
            collateral_withdrawal: 0,
            debt_increase: 0,
            debt_repayment: 100 * UNIT,
        },
    ] {
        reset_budget(&fixture);
        assert_eq!(
            bo.try_adjust_trove(&BorrowerAdjustTroveRequest {
                caller: owner.clone(),
                trove_id: first.id,
                adjustment,
                new_annual_rate: None,
                maximum_upfront_fee: 100 * UNIT,
                ordering_hint: empty_hint(),
            }),
            Err(Ok(Error::ProtocolShutdown))
        );
        assert_eq!(manager.latest_trove(&first.id), first_before);
        assert_eq!(collateral.balance(&owner), owner_collateral_before);
        assert_eq!(star_usd.balance(&owner), owner_star_usd_before);
        assert_eq!(
            collateral.balance(&fixture.active_pool),
            active_pool_collateral_before
        );
    }
    reset_budget(&fixture);
    assert_eq!(
        bo.try_adjust_trove(&BorrowerAdjustTroveRequest {
            caller: owner.clone(),
            trove_id: first.id,
            adjustment: Adjustment {
                collateral_deposit: 0,
                collateral_withdrawal: 0,
                debt_increase: 0,
                debt_repayment: 0,
            },
            new_annual_rate: Some(RATE_SCALE * 7 / 100),
            maximum_upfront_fee: 100 * UNIT,
            ordering_hint: empty_hint(),
        }),
        Err(Ok(Error::ProtocolShutdown))
    );
    assert_eq!(manager.latest_trove(&first.id), first_before);

    reset_budget(&fixture);
    assert_eq!(
        bo.try_switch_batch(&BatchSwitchRequest {
            owner: second_owner,
            trove_id: second.id,
            new_batch_manager: Some(batch_manager.clone()),
            individual_interest_rate: RATE_SCALE * 6 / 100,
            maximum_upfront_fee: 100 * UNIT,
            ordering_hint: empty_hint(),
        }),
        Err(Ok(Error::ProtocolShutdown))
    );
    assert_eq!(manager.latest_trove(&second.id), second_before);
    reset_budget(&fixture);
    assert_eq!(
        bo.try_set_batch_parameters(&BatchUpdateRequest {
            manager: batch_manager.clone(),
            annual_interest_rate: RATE_SCALE * 6 / 100,
            annual_management_fee: RATE_SCALE / 100,
            maximum_upfront_fee: 100 * UNIT,
            ordering_hints: soroban_sdk::Vec::new(&fixture.env),
        }),
        Err(Ok(Error::ProtocolShutdown))
    );
    assert_eq!(manager.latest_batch(&batch_manager), batch_before);
}

fn liquidation_fixture() -> (Fixture, u32, i128) {
    let fixture = setup();
    let safe_owner = Address::generate(&fixture.env);
    let target_owner = Address::generate(&fixture.env);
    mint_collateral(&fixture, &safe_owner, 220 * UNIT);
    mint_collateral(&fixture, &target_owner, 20 * UNIT);
    let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    let safe = bo.open_trove(&open_request(
        &safe_owner,
        200 * UNIT,
        1_000 * UNIT,
        RATE_SCALE / 20,
        empty_hint(),
    ));
    reset_budget(&fixture);
    let target = bo.open_trove(&open_request(
        &target_owner,
        20 * UNIT,
        1_000 * UNIT,
        RATE_SCALE * 6 / 100,
        OrderingHint {
            previous_id: Some(safe.id),
            next_id: None,
        },
    ));
    let latest =
        TroveManagerClient::new(&fixture.env, &fixture.trove_manager).latest_trove(&target.id);
    let numerator = latest
        .entire_debt
        .checked_mul(risk_parameters().minimum_collateral_ratio)
        .unwrap();
    let price_at_mcr =
        numerator.checked_add(latest.entire_collateral - 1).unwrap() / latest.entire_collateral;
    (fixture, target.id, price_at_mcr)
}

#[test]
fn liquidation_boundary_is_strictly_below_the_minimum_collateral_ratio() {
    let (safe_fixture, safe_target, price_at_mcr) = liquidation_fixture();
    let safe_manager = TroveManagerClient::new(&safe_fixture.env, &safe_fixture.trove_manager);
    let safe_latest = safe_manager.latest_trove(&safe_target);
    assert!(
        protocol_shared::math::collateral_ratio(
            &safe_fixture.env,
            safe_latest.entire_collateral,
            safe_latest.entire_debt,
            price_at_mcr,
        )
        .unwrap()
            >= risk_parameters().minimum_collateral_ratio
    );
    XlmUsdTestOracleClient::new(&safe_fixture.env, &safe_fixture.price_feed)
        .set_price(&safe_fixture.admin, &price_at_mcr);
    reset_budget(&safe_fixture);
    assert_eq!(
        BranchManagerClient::new(&safe_fixture.env, &safe_fixture.branch_manager)
            .try_batch_liquidate_troves(
                &Address::generate(&safe_fixture.env),
                &soroban_sdk::vec![&safe_fixture.env, safe_target],
            ),
        Err(Ok(branch_manager::Error::NothingToLiquidate))
    );
    assert_eq!(safe_manager.trove(&safe_target).status, TroveStatus::Active);

    let (unsafe_fixture, unsafe_target, mut unsafe_price) = liquidation_fixture();
    let unsafe_manager =
        TroveManagerClient::new(&unsafe_fixture.env, &unsafe_fixture.trove_manager);
    let unsafe_latest = unsafe_manager.latest_trove(&unsafe_target);
    while protocol_shared::math::collateral_ratio(
        &unsafe_fixture.env,
        unsafe_latest.entire_collateral,
        unsafe_latest.entire_debt,
        unsafe_price,
    )
    .unwrap()
        >= risk_parameters().minimum_collateral_ratio
    {
        unsafe_price -= 1;
    }
    XlmUsdTestOracleClient::new(&unsafe_fixture.env, &unsafe_fixture.price_feed)
        .set_price(&unsafe_fixture.admin, &unsafe_price);
    reset_budget(&unsafe_fixture);
    let unsafe_result =
        BranchManagerClient::new(&unsafe_fixture.env, &unsafe_fixture.branch_manager)
            .batch_liquidate_troves(
                &Address::generate(&unsafe_fixture.env),
                &soroban_sdk::vec![&unsafe_fixture.env, unsafe_target],
            );
    assert_eq!(unsafe_result.troves_liquidated, 1);
    assert_eq!(
        unsafe_manager.trove(&unsafe_target).status,
        TroveStatus::ClosedByLiquidation
    );
}

#[test]
fn collateral_shutdown_redemption_and_valuation_follow_live_prices() {
    for quote in [80, 30] {
        let fixture = setup();
        let env = &fixture.env;
        let owner = Address::generate(env);
        mint_collateral(&fixture, &owner, 20 * UNIT);
        let trove = BorrowerOperationsClient::new(env, &fixture.borrower_operations).open_trove(
            &open_request(
                &owner,
                20 * UNIT,
                1_000 * UNIT,
                RATE_SCALE / 20,
                empty_hint(),
            ),
        );
        let oracle = XlmUsdTestOracleClient::new(env, &fixture.price_feed);
        let branch = BranchManagerClient::new(env, &fixture.branch_manager);
        oracle.set_price(&fixture.admin, &(49 * PRICE_SCALE));
        env.set_auths(&[]);
        let shutdown_at = branch.shutdown();
        env.mock_all_auths();
        oracle.set_price(&fixture.admin, &(quote * PRICE_SCALE));
        env.set_auths(&[]);
        reset_budget(&fixture);
        assert_eq!(branch.shutdown_price(), quote * PRICE_SCALE);
        let latest = TroveManagerClient::new(env, &fixture.trove_manager).latest_trove(&trove.id);
        assert_eq!(
            branch.total_collateral_ratio(),
            protocol_shared::math::collateral_ratio(
                env,
                latest.entire_collateral,
                latest.entire_debt,
                quote * PRICE_SCALE,
            )
            .unwrap()
        );
        assert!(!branch.minting_debt_allowed());
        assert!(!branch.redemption_state().redeemable);
        let ids = vec![env, trove.id];
        let amount = 100 * UNIT;
        assert!(branch
            .try_urgent_redemption(&owner, &amount, &ids, &0)
            .is_err());
        let transfer = MockAuthInvoke {
            contract: &fixture.star_usd,
            fn_name: "transfer",
            args: (
                &owner,
                MuxedAddress::from(fixture.branch_manager.clone()),
                amount,
            )
                .into_val(env),
            sub_invokes: &[],
        };
        let redeem = MockAuthInvoke {
            contract: &fixture.branch_manager,
            fn_name: "urgent_redemption",
            args: (&owner, amount, ids.clone(), 0_i128).into_val(env),
            sub_invokes: &[transfer],
        };
        reset_budget(&fixture);
        let result = branch
            .mock_auths(&[MockAuth {
                address: &owner,
                invoke: &redeem,
            }])
            .urgent_redemption(&owner, &amount, &ids, &0);
        assert_eq!(result.redeemed_debt, amount);
        assert_eq!(
            result.collateral_sent,
            amount * (RATE_SCALE + risk_parameters().urgent_redemption_bonus)
                / (quote * PRICE_SCALE)
        );
        assert_eq!(branch.shutdown_time(), shutdown_at);
    }
}

#[test]
fn collateral_shutdown_liquidation_uses_current_price() {
    let (fixture, target, _) = liquidation_fixture();
    let env = &fixture.env;
    let oracle = XlmUsdTestOracleClient::new(env, &fixture.price_feed);
    let branch = BranchManagerClient::new(env, &fixture.branch_manager);
    oracle.set_price(&fixture.admin, &(8 * PRICE_SCALE));
    env.set_auths(&[]);
    let shutdown_at = branch.shutdown();
    let liquidator = Address::generate(env);
    let ids = vec![env, target];
    for quote in [100, 30] {
        env.mock_all_auths();
        oracle.set_price(&fixture.admin, &(quote * PRICE_SCALE));
        env.set_auths(&[]);
        reset_budget(&fixture);
        assert!(branch
            .try_batch_liquidate_troves(&liquidator, &ids)
            .is_err());
        let call = MockAuthInvoke {
            contract: &fixture.branch_manager,
            fn_name: "batch_liquidate_troves",
            args: (&liquidator, &ids).into_val(env),
            sub_invokes: &[],
        };
        reset_budget(&fixture);
        let result = branch
            .mock_auths(&[MockAuth {
                address: &liquidator,
                invoke: &call,
            }])
            .try_batch_liquidate_troves(&liquidator, &ids);
        if quote == 100 {
            assert_eq!(result, Err(Ok(branch_manager::Error::NothingToLiquidate)));
        } else {
            assert_eq!(result.unwrap().unwrap().troves_liquidated, 1);
        }
        assert_eq!(branch.shutdown_time(), shutdown_at);
    }
}
