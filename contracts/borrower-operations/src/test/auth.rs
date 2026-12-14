use super::*;

pub(super) fn open_with_exact_wallet_auth(
    fixture: &Fixture,
    owner: &Address,
    request: &BorrowerOpenTroveRequest,
) -> protocol_shared::troves::Trove {
    fixture.env.set_auths(&[]);

    let collateral_transfer = MockAuthInvoke {
        contract: &fixture.collateral,
        fn_name: "transfer",
        args: (
            owner,
            MuxedAddress::from(fixture.active_pool.clone()),
            request.collateral_amount,
        )
            .into_val(&fixture.env),
        sub_invokes: &[],
    };
    let transfer_invocations = [collateral_transfer];
    let active_pool_deposit = MockAuthInvoke {
        contract: &fixture.active_pool,
        fn_name: "deposit",
        args: (
            &fixture.borrower_operations,
            owner,
            request.collateral_amount,
        )
            .into_val(&fixture.env),
        sub_invokes: &transfer_invocations,
    };
    let open_invocations = [active_pool_deposit];
    let open = MockAuthInvoke {
        contract: &fixture.borrower_operations,
        fn_name: "open_trove",
        args: (request.clone(),).into_val(&fixture.env),
        sub_invokes: &open_invocations,
    };
    let auths = [MockAuth {
        address: owner,
        invoke: &open,
    }];

    BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations)
        .mock_auths(&auths)
        .open_trove(request)
}

#[test]
fn open_and_withdrawal_adjustment_use_exact_wallet_authorization_trees() {
    let fixture = setup();
    let owner = Address::generate(&fixture.env);
    mint_collateral(&fixture, &owner, 25 * UNIT);
    let request = open_request(
        &owner,
        25 * UNIT,
        1_000 * UNIT,
        RATE_SCALE / 20,
        empty_hint(),
    );
    let trove = open_with_exact_wallet_auth(&fixture, &owner, &request);

    let adjustment = BorrowerAdjustTroveRequest {
        caller: owner.clone(),
        trove_id: trove.id,
        adjustment: Adjustment {
            collateral_deposit: 0,
            collateral_withdrawal: UNIT,
            debt_increase: 0,
            debt_repayment: 0,
        },
        new_annual_rate: None,
        maximum_upfront_fee: 0,
        ordering_hint: empty_hint(),
    };
    let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);

    fixture.env.set_auths(&[]);
    assert!(bo.try_adjust_trove(&adjustment).is_err());
    assert_eq!(
        TroveManagerClient::new(&fixture.env, &fixture.trove_manager)
            .trove(&trove.id)
            .collateral,
        25 * UNIT
    );

    let adjust = MockAuthInvoke {
        contract: &fixture.borrower_operations,
        fn_name: "adjust_trove",
        args: (adjustment.clone(),).into_val(&fixture.env),
        sub_invokes: &[],
    };
    let auths = [MockAuth {
        address: &owner,
        invoke: &adjust,
    }];
    fixture.env.cost_estimate().budget().reset_unlimited();
    let adjusted = bo.mock_auths(&auths).adjust_trove(&adjustment);
    assert_eq!(adjusted.collateral, 24 * UNIT);
}

#[test]
fn delegate_and_batch_configuration_use_exact_wallet_authorization_trees() {
    let fixture = setup();
    let owner = Address::generate(&fixture.env);
    let delegate = Address::generate(&fixture.env);
    let manager = Address::generate(&fixture.env);
    mint_collateral(&fixture, &owner, 25 * UNIT);
    let trove = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations)
        .open_trove(&open_request(
            &owner,
            25 * UNIT,
            1_000 * UNIT,
            RATE_SCALE / 20,
            empty_hint(),
        ));
    let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);

    fixture.env.set_auths(&[]);
    assert!(bo
        .try_set_interest_delegate(
            &owner,
            &trove.id,
            &delegate,
            &(RATE_SCALE * 3 / 100),
            &(RATE_SCALE * 7 / 100),
            &60,
        )
        .is_err());
    let set_delegate = MockAuthInvoke {
        contract: &fixture.borrower_operations,
        fn_name: "set_interest_delegate",
        args: (
            &owner,
            trove.id,
            &delegate,
            RATE_SCALE * 3 / 100,
            RATE_SCALE * 7 / 100,
            60_u64,
        )
            .into_val(&fixture.env),
        sub_invokes: &[],
    };
    let set_delegate_auth = [MockAuth {
        address: &owner,
        invoke: &set_delegate,
    }];
    bo.mock_auths(&set_delegate_auth).set_interest_delegate(
        &owner,
        &trove.id,
        &delegate,
        &(RATE_SCALE * 3 / 100),
        &(RATE_SCALE * 7 / 100),
        &60,
    );

    fixture
        .env
        .ledger()
        .set_timestamp(fixture.env.ledger().timestamp() + 60);
    let delegated_adjustment = BorrowerAdjustTroveRequest {
        caller: delegate.clone(),
        trove_id: trove.id,
        adjustment: Adjustment {
            collateral_deposit: 0,
            collateral_withdrawal: 0,
            debt_increase: 0,
            debt_repayment: 0,
        },
        new_annual_rate: Some(RATE_SCALE * 6 / 100),
        maximum_upfront_fee: 100 * UNIT,
        ordering_hint: empty_hint(),
    };
    let delegate_adjust = MockAuthInvoke {
        contract: &fixture.borrower_operations,
        fn_name: "adjust_trove",
        args: (delegated_adjustment.clone(),).into_val(&fixture.env),
        sub_invokes: &[],
    };
    let delegate_adjust_auth = [MockAuth {
        address: &delegate,
        invoke: &delegate_adjust,
    }];
    let delegated_trove = bo
        .mock_auths(&delegate_adjust_auth)
        .adjust_trove(&delegated_adjustment);
    assert_eq!(delegated_trove.annual_interest_rate, RATE_SCALE * 6 / 100);

    let remove_delegate = MockAuthInvoke {
        contract: &fixture.borrower_operations,
        fn_name: "remove_interest_delegate",
        args: (&owner, trove.id).into_val(&fixture.env),
        sub_invokes: &[],
    };
    let remove_delegate_auth = [MockAuth {
        address: &owner,
        invoke: &remove_delegate,
    }];
    bo.mock_auths(&remove_delegate_auth)
        .remove_interest_delegate(&owner, &trove.id);
    assert_eq!(bo.interest_delegate(&trove.id), None);

    fixture.env.set_auths(&[]);
    assert!(bo
        .try_register_batch_manager(
            &manager,
            &(RATE_SCALE / 100),
            &(RATE_SCALE / 10),
            &60,
            &(RATE_SCALE / 20),
            &(RATE_SCALE / 100),
        )
        .is_err());
    let register_batch = MockAuthInvoke {
        contract: &fixture.borrower_operations,
        fn_name: "register_batch_manager",
        args: (
            &manager,
            RATE_SCALE / 100,
            RATE_SCALE / 10,
            60_u64,
            RATE_SCALE / 20,
            RATE_SCALE / 100,
        )
            .into_val(&fixture.env),
        sub_invokes: &[],
    };
    let register_batch_auth = [MockAuth {
        address: &manager,
        invoke: &register_batch,
    }];
    bo.mock_auths(&register_batch_auth).register_batch_manager(
        &manager,
        &(RATE_SCALE / 100),
        &(RATE_SCALE / 10),
        &60,
        &(RATE_SCALE / 20),
        &(RATE_SCALE / 100),
    );

    let batch_update = BatchUpdateRequest {
        manager: manager.clone(),
        annual_interest_rate: RATE_SCALE / 20,
        annual_management_fee: RATE_SCALE / 200,
        maximum_upfront_fee: 0,
        ordering_hints: soroban_sdk::Vec::new(&fixture.env),
    };
    let update_batch = MockAuthInvoke {
        contract: &fixture.borrower_operations,
        fn_name: "set_batch_parameters",
        args: (batch_update.clone(),).into_val(&fixture.env),
        sub_invokes: &[],
    };
    let update_batch_auth = [MockAuth {
        address: &manager,
        invoke: &update_batch,
    }];
    let updated = bo
        .mock_auths(&update_batch_auth)
        .set_batch_parameters(&batch_update);
    assert_eq!(updated.annual_management_fee, RATE_SCALE / 200);

    let switch = BatchSwitchRequest {
        owner: owner.clone(),
        trove_id: trove.id,
        new_batch_manager: Some(manager),
        individual_interest_rate: RATE_SCALE / 20,
        maximum_upfront_fee: 100 * UNIT,
        ordering_hint: empty_hint(),
    };
    let switch_batch = MockAuthInvoke {
        contract: &fixture.borrower_operations,
        fn_name: "switch_batch",
        args: (switch.clone(),).into_val(&fixture.env),
        sub_invokes: &[],
    };
    let switch_batch_auth = [MockAuth {
        address: &owner,
        invoke: &switch_batch,
    }];
    fixture.env.cost_estimate().budget().reset_unlimited();
    let switched = bo.mock_auths(&switch_batch_auth).switch_batch(&switch);
    assert!(switched.batch_manager.is_some());

    let caller = Address::generate(&fixture.env);
    let kick = MockAuthInvoke {
        contract: &fixture.borrower_operations,
        fn_name: "kick_from_batch",
        args: (&caller, trove.id, empty_hint()).into_val(&fixture.env),
        sub_invokes: &[],
    };
    let kick_auth = [MockAuth {
        address: &caller,
        invoke: &kick,
    }];
    assert_eq!(
        bo.mock_auths(&kick_auth)
            .try_kick_from_batch(&caller, &trove.id, &empty_hint()),
        Err(Ok(Error::BatchShareRatioNotExceeded))
    );
}

#[test]
fn stability_pool_wallet_calls_use_exact_authorization_trees() {
    let fixture = setup();
    let depositor = Address::generate(&fixture.env);
    mint_collateral(&fixture, &depositor, 25 * UNIT);
    BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations).open_trove(
        &open_request(
            &depositor,
            25 * UNIT,
            1_000 * UNIT,
            RATE_SCALE / 20,
            empty_hint(),
        ),
    );
    let pool = StabilityPoolClient::new(&fixture.env, &fixture.stability_pool);
    let amount = 300 * UNIT;
    fixture
        .env
        .ledger()
        .set_timestamp(fixture.env.ledger().timestamp() + 7 * 24 * 60 * 60);
    assert!(ActivePoolClient::new(&fixture.env, &fixture.active_pool).pending_interest() > 0);

    fixture.env.set_auths(&[]);
    assert!(pool.try_provide(&depositor, &amount, &true).is_err());
    let transfer = MockAuthInvoke {
        contract: &fixture.star_usd,
        fn_name: "transfer",
        args: (
            &depositor,
            MuxedAddress::from(fixture.stability_pool.clone()),
            amount,
        )
            .into_val(&fixture.env),
        sub_invokes: &[],
    };
    let provide_sub_invocations = [transfer];
    let provide = MockAuthInvoke {
        contract: &fixture.stability_pool,
        fn_name: "provide",
        args: (&depositor, amount, true).into_val(&fixture.env),
        sub_invokes: &provide_sub_invocations,
    };
    let provide_auth = [MockAuth {
        address: &depositor,
        invoke: &provide,
    }];
    pool.mock_auths(&provide_auth)
        .provide(&depositor, &amount, &true);
    assert_eq!(pool.depositor(&depositor).compounded_deposit, amount);
    assert_eq!(
        ActivePoolClient::new(&fixture.env, &fixture.active_pool).pending_interest(),
        0
    );

    let withdrawal = 100 * UNIT;
    fixture.env.set_auths(&[]);
    assert!(pool.try_withdraw(&depositor, &withdrawal, &true).is_err());
    let withdraw = MockAuthInvoke {
        contract: &fixture.stability_pool,
        fn_name: "withdraw",
        args: (&depositor, withdrawal, true).into_val(&fixture.env),
        sub_invokes: &[],
    };
    let withdraw_auth = [MockAuth {
        address: &depositor,
        invoke: &withdraw,
    }];
    assert_eq!(
        pool.mock_auths(&withdraw_auth)
            .withdraw(&depositor, &withdrawal, &true),
        withdrawal
    );

    fixture.env.set_auths(&[]);
    assert!(pool.try_claim_collateral(&depositor).is_err());
    let claim = MockAuthInvoke {
        contract: &fixture.stability_pool,
        fn_name: "claim_collateral",
        args: (&depositor,).into_val(&fixture.env),
        sub_invokes: &[],
    };
    let claim_auth = [MockAuth {
        address: &depositor,
        invoke: &claim,
    }];
    assert_eq!(
        pool.mock_auths(&claim_auth)
            .try_claim_collateral(&depositor),
        Err(Ok(stability_pool::Error::InvalidAmount))
    );
}

#[test]
fn permissionless_liquidation_still_requires_the_declared_caller() {
    let fixture = setup();
    let caller = Address::generate(&fixture.env);
    let ids = soroban_sdk::Vec::<u32>::new(&fixture.env);
    let branch = BranchManagerClient::new(&fixture.env, &fixture.branch_manager);

    fixture.env.set_auths(&[]);
    assert!(branch.try_batch_liquidate_troves(&caller, &ids).is_err());

    let liquidate = MockAuthInvoke {
        contract: &fixture.branch_manager,
        fn_name: "batch_liquidate_troves",
        args: (&caller, ids.clone()).into_val(&fixture.env),
        sub_invokes: &[],
    };
    let auths = [MockAuth {
        address: &caller,
        invoke: &liquidate,
    }];
    assert_eq!(
        branch
            .mock_auths(&auths)
            .try_batch_liquidate_troves(&caller, &ids),
        Err(Ok(branch_manager::Error::EmptyLiquidationBatch))
    );
}
