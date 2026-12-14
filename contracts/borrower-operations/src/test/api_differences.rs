use super::*;

/// DEC-01: repayment that would leave debt below minimum is rejected; the
/// requested `starUSD` is not burned and trove/SAC state is unchanged.
#[test]
fn excessive_repayment_rejects_below_minimum_debt_without_burning_star_usd() {
    let fixture = setup();
    let owner = Address::generate(&fixture.env);
    mint_collateral(&fixture, &owner, 25 * UNIT);
    let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    let trove = bo.open_trove(&open_request(
        &owner,
        25 * UNIT,
        1_000 * UNIT,
        RATE_SCALE / 20,
        empty_hint(),
    ));
    let manager = TroveManagerClient::new(&fixture.env, &fixture.trove_manager);
    let latest = manager.latest_trove(&trove.id);
    let minimum_debt = risk_parameters().minimum_debt;
    assert!(latest.entire_debt > minimum_debt);
    let repayment = latest.entire_debt - minimum_debt + 1;
    let star_usd = TokenClient::new(&fixture.env, &fixture.star_usd);
    assert!(star_usd.balance(&owner) >= repayment);

    let owner_star_before = star_usd.balance(&owner);
    let owner_coll_before = TokenClient::new(&fixture.env, &fixture.collateral).balance(&owner);
    let pool_coll_before =
        ActivePoolClient::new(&fixture.env, &fixture.active_pool).accounted_collateral();
    let pool_debt_before = ActivePoolClient::new(&fixture.env, &fixture.active_pool).debt();
    let recorded_before = manager.trove(&trove.id);

    fixture.env.cost_estimate().budget().reset_unlimited();
    assert_eq!(
        bo.try_adjust_trove(&BorrowerAdjustTroveRequest {
            caller: owner.clone(),
            trove_id: trove.id,
            adjustment: Adjustment {
                collateral_deposit: 0,
                collateral_withdrawal: 0,
                debt_increase: 0,
                debt_repayment: repayment,
            },
            new_annual_rate: None,
            maximum_upfront_fee: 0,
            ordering_hint: empty_hint(),
        }),
        Err(Ok(Error::BelowMinimumDebt))
    );

    assert_eq!(star_usd.balance(&owner), owner_star_before);
    assert_eq!(
        TokenClient::new(&fixture.env, &fixture.collateral).balance(&owner),
        owner_coll_before
    );
    assert_eq!(
        ActivePoolClient::new(&fixture.env, &fixture.active_pool).accounted_collateral(),
        pool_coll_before
    );
    assert_eq!(
        ActivePoolClient::new(&fixture.env, &fixture.active_pool).debt(),
        pool_debt_before
    );
    let recorded_after = manager.trove(&trove.id);
    assert_eq!(recorded_after, recorded_before);
    assert_eq!(
        TroveNftClient::new(&fixture.env, &fixture.trove_nft).owner_of(&trove.id),
        owner
    );
}

/// DEC-03: equal min/max is a legal fixed-rate delegate range; reversed
/// bounds are rejected.
#[test]
fn equal_delegate_bounds_are_fixed_rate_and_reversed_bounds_fail() {
    let fixture = setup();
    let owner = Address::generate(&fixture.env);
    let delegate = Address::generate(&fixture.env);
    mint_collateral(&fixture, &owner, 25 * UNIT);
    let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    let trove = bo.open_trove(&open_request(
        &owner,
        25 * UNIT,
        1_000 * UNIT,
        RATE_SCALE * 5 / 100,
        empty_hint(),
    ));
    let fixed = RATE_SCALE * 5 / 100;

    bo.set_interest_delegate(&owner, &trove.id, &delegate, &fixed, &fixed, &60);
    let stored = bo
        .interest_delegate(&trove.id)
        .expect("equal bounds must store a delegate");
    assert_eq!(stored.account, delegate);
    assert_eq!(stored.minimum_rate, fixed);
    assert_eq!(stored.maximum_rate, fixed);

    let other = Address::generate(&fixture.env);
    assert_eq!(
        bo.try_set_interest_delegate(
            &owner,
            &trove.id,
            &other,
            &(RATE_SCALE * 7 / 100),
            &(RATE_SCALE * 3 / 100),
            &60,
        ),
        Err(Ok(Error::DelegateRangeInvalid))
    );
    let still = bo
        .interest_delegate(&trove.id)
        .expect("failed reversed bounds must not clear the stored delegate");
    assert_eq!(still.account, delegate);
    assert_eq!(still.minimum_rate, fixed);
    assert_eq!(still.maximum_rate, fixed);
}

/// DEC-04: delegation is rejected while batched; leave is a separate
/// `switch_batch`, after which the owner may assign a delegate.
#[test]
fn set_interest_delegate_rejected_while_batched_until_explicit_leave() {
    let fixture = setup();
    let manager = Address::generate(&fixture.env);
    let owner = Address::generate(&fixture.env);
    let delegate = Address::generate(&fixture.env);
    mint_collateral(&fixture, &owner, 25 * UNIT);
    let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    fixture.env.cost_estimate().budget().reset_unlimited();
    bo.register_batch_manager(
        &manager,
        &(RATE_SCALE / 100),
        &(RATE_SCALE / 10),
        &60_u64,
        &(RATE_SCALE / 20),
        &(RATE_SCALE / 100),
    );
    fixture.env.cost_estimate().budget().reset_unlimited();
    let trove = bo.open_trove(&BorrowerOpenTroveRequest {
        owner: owner.clone(),
        collateral_amount: 25 * UNIT,
        borrowed_amount: 1_000 * UNIT,
        annual_interest_rate: RATE_SCALE / 20,
        maximum_upfront_fee: 100 * UNIT,
        batch_manager: Some(manager.clone()),
        ordering_hint: empty_hint(),
    });
    assert_eq!(
        TroveManagerClient::new(&fixture.env, &fixture.trove_manager)
            .trove(&trove.id)
            .batch_manager,
        Some(manager.clone())
    );

    assert_eq!(
        bo.try_set_interest_delegate(
            &owner,
            &trove.id,
            &delegate,
            &(RATE_SCALE * 5 / 100),
            &(RATE_SCALE * 5 / 100),
            &60,
        ),
        Err(Ok(Error::TroveNotActive))
    );
    assert_eq!(bo.interest_delegate(&trove.id), None);
    assert_eq!(
        TroveManagerClient::new(&fixture.env, &fixture.trove_manager)
            .trove(&trove.id)
            .batch_manager,
        Some(manager)
    );

    fixture.env.cost_estimate().budget().reset_unlimited();
    let left = bo.switch_batch(&BatchSwitchRequest {
        owner: owner.clone(),
        trove_id: trove.id,
        new_batch_manager: None,
        individual_interest_rate: RATE_SCALE * 5 / 100,
        maximum_upfront_fee: 100 * UNIT,
        ordering_hint: empty_hint(),
    });
    assert_eq!(left.batch_manager, None);

    bo.set_interest_delegate(
        &owner,
        &trove.id,
        &delegate,
        &(RATE_SCALE * 5 / 100),
        &(RATE_SCALE * 5 / 100),
        &60,
    );
    let stored = bo
        .interest_delegate(&trove.id)
        .expect("delegate assignment must succeed after leave");
    assert_eq!(stored.account, delegate);
    assert_eq!(
        TroveManagerClient::new(&fixture.env, &fixture.trove_manager)
            .trove(&trove.id)
            .batch_manager,
        None
    );
}
