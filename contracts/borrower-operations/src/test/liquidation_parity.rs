use super::*;
use protocol_shared::troves::Trove;

// Behavioral references at the pinned Ebisu commit:
// - contracts/test/criticalThreshold.t.sol
// - contracts/test/liquidations.t.sol and liquidationsLST.t.sol
// - contracts/test/interestRateAggregate.t.sol
// - contracts/test/shutdown.t.sol

fn reset_budget(fixture: &Fixture) {
    fixture.env.cost_estimate().budget().reset_unlimited();
}

fn open_pair(
    fixture: &Fixture,
    first_collateral: i128,
    second_collateral: i128,
) -> (Address, Trove, Address, Trove) {
    let first_owner = Address::generate(&fixture.env);
    let second_owner = Address::generate(&fixture.env);
    mint_collateral(fixture, &first_owner, first_collateral + 20 * UNIT);
    mint_collateral(fixture, &second_owner, second_collateral + 20 * UNIT);
    let borrower_operations =
        BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    let first = borrower_operations.open_trove(&open_request(
        &first_owner,
        first_collateral,
        1_000 * UNIT,
        RATE_SCALE * 4 / 100,
        empty_hint(),
    ));
    reset_budget(fixture);
    let second = borrower_operations.open_trove(&open_request(
        &second_owner,
        second_collateral,
        1_000 * UNIT,
        RATE_SCALE * 5 / 100,
        OrderingHint {
            previous_id: Some(first.id),
            next_id: None,
        },
    ));
    (first_owner, first, second_owner, second)
}

fn set_price(fixture: &Fixture, price: i128) {
    XlmUsdTestOracleClient::new(&fixture.env, &fixture.price_feed)
        .set_price(&fixture.admin, &price);
    reset_budget(fixture);
}

#[test]
fn recovery_mode_does_not_raise_the_liquidation_threshold_to_ccr() {
    let fixture = setup();
    let (_, _, _, target) = open_pair(&fixture, 20 * UNIT, 14 * UNIT);
    set_price(&fixture, 80 * PRICE_SCALE);

    let branch = BranchManagerClient::new(&fixture.env, &fixture.branch_manager);
    let manager = TroveManagerClient::new(&fixture.env, &fixture.trove_manager);
    let latest = manager.latest_trove(&target.id);
    let ratio = protocol_shared::math::collateral_ratio(
        &fixture.env,
        latest.entire_collateral,
        latest.entire_debt,
        80 * PRICE_SCALE,
    )
    .unwrap();
    assert!(branch.total_collateral_ratio() < risk_parameters().critical_collateral_ratio);
    assert!(ratio >= risk_parameters().minimum_collateral_ratio);
    assert!(ratio < risk_parameters().critical_collateral_ratio);

    assert_eq!(
        branch.try_batch_liquidate_troves(
            &Address::generate(&fixture.env),
            &soroban_sdk::vec![&fixture.env, target.id],
        ),
        Err(Ok(branch_manager::Error::NothingToLiquidate))
    );
    assert_eq!(manager.trove(&target.id).status, TroveStatus::Active);
}

#[test]
fn recovery_mode_borrowing_must_restore_the_branch_to_ccr() {
    let fixture = setup();
    let (_, _, owner, target) = open_pair(&fixture, 20 * UNIT, 14 * UNIT);
    set_price(&fixture, 80 * PRICE_SCALE);
    let branch = BranchManagerClient::new(&fixture.env, &fixture.branch_manager);
    let borrower_operations =
        BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    let collateral = TokenClient::new(&fixture.env, &fixture.collateral);
    let star_usd = TokenClient::new(&fixture.env, &fixture.star_usd);
    let collateral_before = collateral.balance(&owner);
    let star_usd_before = star_usd.balance(&owner);

    let request = |collateral_deposit| BorrowerAdjustTroveRequest {
        caller: owner.clone(),
        trove_id: target.id,
        adjustment: Adjustment {
            collateral_deposit,
            collateral_withdrawal: 0,
            debt_increase: UNIT,
            debt_repayment: 0,
        },
        new_annual_rate: None,
        maximum_upfront_fee: 100 * UNIT,
        ordering_hint: empty_hint(),
    };
    assert_eq!(
        borrower_operations.try_adjust_trove(&request(0)),
        Err(Ok(Error::BelowCriticalCollateralRatio))
    );
    assert_eq!(collateral.balance(&owner), collateral_before);
    assert_eq!(star_usd.balance(&owner), star_usd_before);

    reset_budget(&fixture);
    let adjusted = borrower_operations.adjust_trove(&request(10 * UNIT));
    assert_eq!(adjusted.collateral, 24 * UNIT);
    assert_eq!(star_usd.balance(&owner), star_usd_before + UNIT);
    assert!(branch.total_collateral_ratio() >= risk_parameters().critical_collateral_ratio);
}

#[test]
fn recovery_mode_opening_must_restore_the_branch_to_ccr() {
    let fixture = setup();
    let (_, _, _, previous) = open_pair(&fixture, 20 * UNIT, 14 * UNIT);
    set_price(&fixture, 80 * PRICE_SCALE);
    let owner = Address::generate(&fixture.env);
    mint_collateral(&fixture, &owner, 60 * UNIT);
    let borrower_operations =
        BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    let manager = TroveManagerClient::new(&fixture.env, &fixture.trove_manager);
    let branch = BranchManagerClient::new(&fixture.env, &fixture.branch_manager);
    let collateral = TokenClient::new(&fixture.env, &fixture.collateral);
    let collateral_before = collateral.balance(&owner);

    assert_eq!(
        borrower_operations.try_open_trove(&open_request(
            &owner,
            20 * UNIT,
            1_000 * UNIT,
            RATE_SCALE * 6 / 100,
            empty_hint(),
        )),
        Err(Ok(Error::BelowCriticalCollateralRatio))
    );
    assert_eq!(manager.active_count(), 2);
    assert_eq!(collateral.balance(&owner), collateral_before);

    reset_budget(&fixture);
    let opened = borrower_operations.open_trove(&open_request(
        &owner,
        30 * UNIT,
        1_000 * UNIT,
        RATE_SCALE * 6 / 100,
        OrderingHint {
            previous_id: Some(previous.id),
            next_id: None,
        },
    ));
    assert_eq!(opened.collateral, 30 * UNIT);
    assert_eq!(manager.active_count(), 3);
    assert!(branch.total_collateral_ratio() >= risk_parameters().critical_collateral_ratio);
}

#[test]
fn recovery_mode_adjustment_must_restore_an_under_mcr_trove() {
    let fixture = setup();
    let (_, _, owner, target) = open_pair(&fixture, 20 * UNIT, 14 * UNIT);
    set_price(&fixture, 75 * PRICE_SCALE);
    let manager = TroveManagerClient::new(&fixture.env, &fixture.trove_manager);
    let borrower_operations =
        BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    let branch = BranchManagerClient::new(&fixture.env, &fixture.branch_manager);
    let latest = manager.latest_trove(&target.id);
    assert!(
        protocol_shared::math::collateral_ratio(
            &fixture.env,
            latest.entire_collateral,
            latest.entire_debt,
            75 * PRICE_SCALE,
        )
        .unwrap()
            < risk_parameters().minimum_collateral_ratio
    );
    assert!(branch.total_collateral_ratio() < risk_parameters().critical_collateral_ratio);

    let request = |collateral_deposit| BorrowerAdjustTroveRequest {
        caller: owner.clone(),
        trove_id: target.id,
        adjustment: Adjustment {
            collateral_deposit,
            collateral_withdrawal: 0,
            debt_increase: 0,
            debt_repayment: 0,
        },
        new_annual_rate: None,
        maximum_upfront_fee: 0,
        ordering_hint: empty_hint(),
    };
    let active = ActivePoolClient::new(&fixture.env, &fixture.active_pool);
    let active_before = active.accounted_collateral();
    assert_eq!(
        borrower_operations.try_adjust_trove(&request(UNIT / 2)),
        Err(Ok(Error::BelowMinimumCollateralRatio))
    );
    assert_eq!(active.accounted_collateral(), active_before);

    reset_budget(&fixture);
    let adjusted = borrower_operations.adjust_trove(&request(UNIT));
    assert_eq!(adjusted.collateral, 15 * UNIT);
    let latest = manager.latest_trove(&target.id);
    assert!(
        protocol_shared::math::collateral_ratio(
            &fixture.env,
            latest.entire_collateral,
            latest.entire_debt,
            75 * PRICE_SCALE,
        )
        .unwrap()
            >= risk_parameters().minimum_collateral_ratio
    );
}

#[test]
fn mixed_liquidation_matches_ebisu_split_and_conserves_every_base_unit() {
    let fixture = setup();
    let (depositor, _, risky_owner, risky) = open_pair(&fixture, 30 * UNIT, 12 * UNIT);
    let stability_pool = StabilityPoolClient::new(&fixture.env, &fixture.stability_pool);
    fixture.env.mock_all_auths_allowing_non_root_auth();
    stability_pool.provide(&depositor, &(500 * UNIT), &true);
    fixture.env.mock_all_auths();
    set_price(&fixture, 80 * PRICE_SCALE);

    let manager = TroveManagerClient::new(&fixture.env, &fixture.trove_manager);
    let liquidated = manager.latest_trove(&risky.id);
    let parameters = risk_parameters();
    let deposits = stability_pool.total_deposits();
    let available = deposits - deposits.min(parameters.minimum_stability_pool_balance);
    let debt_offset = liquidated.entire_debt.min(available);
    let collateral_sp_portion = protocol_shared::math::mul_div_floor(
        &fixture.env,
        liquidated.entire_collateral,
        debt_offset,
        liquidated.entire_debt,
    )
    .unwrap();
    let compensation = (collateral_sp_portion / parameters.collateral_gas_comp_divisor)
        .min(parameters.collateral_gas_comp_cap);
    let offset_available = collateral_sp_portion - compensation;
    let offset_cap = protocol_shared::math::mul_div_floor(
        &fixture.env,
        debt_offset,
        RATE_SCALE + parameters.liquidation_penalty_sp,
        80 * PRICE_SCALE,
    )
    .unwrap();
    let collateral_to_sp = offset_available.min(offset_cap);
    let first_surplus = offset_available - collateral_to_sp;
    let debt_redistributed = liquidated.entire_debt - debt_offset;
    let redistribution_available =
        liquidated.entire_collateral - collateral_sp_portion + first_surplus;
    let redistribution_cap = protocol_shared::math::mul_div_floor(
        &fixture.env,
        debt_redistributed,
        RATE_SCALE + parameters.liquidation_penalty_redist,
        80 * PRICE_SCALE,
    )
    .unwrap();
    let collateral_redistributed = redistribution_available.min(redistribution_cap);
    let collateral_surplus = redistribution_available - collateral_redistributed;
    let liquidator = Address::generate(&fixture.env);
    let collateral_token = TokenClient::new(&fixture.env, &fixture.collateral);
    let liquidator_before = collateral_token.balance(&liquidator);

    let totals = BranchManagerClient::new(&fixture.env, &fixture.branch_manager)
        .batch_liquidate_troves(&liquidator, &soroban_sdk::vec![&fixture.env, risky.id]);
    assert_eq!(totals.troves_liquidated, 1);
    assert_eq!(totals.debt_offset, debt_offset);
    assert_eq!(totals.debt_redistributed, debt_redistributed);
    assert_eq!(totals.collateral_to_sp, collateral_to_sp);
    assert_eq!(totals.collateral_redistributed, collateral_redistributed);
    assert_eq!(totals.collateral_surplus, collateral_surplus);
    assert_eq!(totals.collateral_compensation, compensation);
    assert_eq!(
        totals.debt_offset + totals.debt_redistributed,
        liquidated.entire_debt
    );
    assert_eq!(
        totals.collateral_to_sp
            + totals.collateral_redistributed
            + totals.collateral_surplus
            + totals.collateral_compensation,
        liquidated.entire_collateral
    );
    assert_eq!(
        stability_pool.total_deposits(),
        parameters.minimum_stability_pool_balance
    );
    assert_eq!(stability_pool.collateral_balance(), collateral_to_sp);
    assert_eq!(
        DefaultPoolClient::new(&fixture.env, &fixture.default_pool).debt(),
        debt_redistributed
    );
    assert_eq!(
        DefaultPoolClient::new(&fixture.env, &fixture.default_pool).accounted_collateral(),
        collateral_redistributed
    );
    assert_eq!(
        CollSurplusPoolClient::new(&fixture.env, &fixture.collateral_surplus_pool)
            .claimable(&risky_owner),
        collateral_surplus
    );
    assert_eq!(
        collateral_token.balance(&liquidator) - liquidator_before,
        compensation
    );
}

#[test]
fn full_offset_routes_penalized_collateral_and_surplus_without_redistribution() {
    let fixture = setup();
    let (safe_owner, _, risky_owner, risky) = open_pair(&fixture, 30 * UNIT, 135 * UNIT / 10);
    let stability_pool = StabilityPoolClient::new(&fixture.env, &fixture.stability_pool);
    fixture.env.mock_all_auths_allowing_non_root_auth();
    stability_pool.provide(&safe_owner, &(1_000 * UNIT), &true);
    reset_budget(&fixture);
    stability_pool.provide(&risky_owner, &(500 * UNIT), &true);
    fixture.env.mock_all_auths();
    set_price(&fixture, 80 * PRICE_SCALE);

    let manager = TroveManagerClient::new(&fixture.env, &fixture.trove_manager);
    let latest = manager.latest_trove(&risky.id);
    let liquidator = Address::generate(&fixture.env);
    let totals = BranchManagerClient::new(&fixture.env, &fixture.branch_manager)
        .batch_liquidate_troves(&liquidator, &soroban_sdk::vec![&fixture.env, risky.id]);
    assert_eq!(totals.debt_offset, latest.entire_debt);
    assert_eq!(totals.debt_redistributed, 0);
    assert_eq!(totals.collateral_redistributed, 0);
    assert!(totals.collateral_surplus > 0);
    assert_eq!(
        totals.collateral_compensation,
        latest.entire_collateral / risk_parameters().collateral_gas_comp_divisor
    );
    assert_eq!(
        totals.collateral_to_sp + totals.collateral_surplus + totals.collateral_compensation,
        latest.entire_collateral
    );
    assert_eq!(
        DefaultPoolClient::new(&fixture.env, &fixture.default_pool).debt(),
        0
    );
    assert_eq!(
        CollSurplusPoolClient::new(&fixture.env, &fixture.collateral_surplus_pool)
            .claimable(&risky_owner),
        totals.collateral_surplus
    );
    assert_eq!(
        stability_pool.total_deposits(),
        1_500 * UNIT - latest.entire_debt
    );
}

#[test]
fn collateral_compensation_is_capped_on_a_large_full_offset() {
    let fixture = setup();
    set_price(&fixture, 200 * PRICE_SCALE);
    let safe_owner = Address::generate(&fixture.env);
    let risky_owner = Address::generate(&fixture.env);
    mint_collateral(&fixture, &safe_owner, 500 * UNIT);
    mint_collateral(&fixture, &risky_owner, 220 * UNIT);
    let borrower_operations =
        BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    let safe = borrower_operations.open_trove(&open_request(
        &safe_owner,
        500 * UNIT,
        20_000 * UNIT,
        RATE_SCALE * 4 / 100,
        empty_hint(),
    ));
    reset_budget(&fixture);
    let risky = borrower_operations.open_trove(&open_request(
        &risky_owner,
        220 * UNIT,
        20_000 * UNIT,
        RATE_SCALE * 5 / 100,
        OrderingHint {
            previous_id: Some(safe.id),
            next_id: None,
        },
    ));
    let stability_pool = StabilityPoolClient::new(&fixture.env, &fixture.stability_pool);
    fixture.env.mock_all_auths_allowing_non_root_auth();
    stability_pool.provide(&safe_owner, &(20_000 * UNIT), &true);
    reset_budget(&fixture);
    stability_pool.provide(&risky_owner, &(1_000 * UNIT), &true);
    fixture.env.mock_all_auths();
    set_price(&fixture, 90 * PRICE_SCALE);

    let latest =
        TroveManagerClient::new(&fixture.env, &fixture.trove_manager).latest_trove(&risky.id);
    assert!(latest.entire_collateral / risk_parameters().collateral_gas_comp_divisor > UNIT);
    let totals = BranchManagerClient::new(&fixture.env, &fixture.branch_manager)
        .batch_liquidate_troves(
            &Address::generate(&fixture.env),
            &soroban_sdk::vec![&fixture.env, risky.id],
        );
    assert_eq!(totals.debt_offset, latest.entire_debt);
    assert_eq!(totals.debt_redistributed, 0);
    assert_eq!(
        totals.collateral_compensation,
        risk_parameters().collateral_gas_comp_cap
    );
}

#[test]
fn duplicate_liquidation_ids_are_processed_only_once() {
    let fixture = setup();
    let (_, _, _, risky) = open_pair(&fixture, 20 * UNIT, 12 * UNIT);
    set_price(&fixture, 80 * PRICE_SCALE);

    let totals = BranchManagerClient::new(&fixture.env, &fixture.branch_manager)
        .batch_liquidate_troves(
            &Address::generate(&fixture.env),
            &soroban_sdk::vec![&fixture.env, risky.id, risky.id],
        );
    assert_eq!(totals.troves_liquidated, 1);
    assert_eq!(
        TroveManagerClient::new(&fixture.env, &fixture.trove_manager)
            .trove(&risky.id)
            .status,
        TroveStatus::ClosedByLiquidation
    );
}

#[test]
fn debt_bearing_zombie_remains_liquidatable_and_burns_its_nft() {
    let fixture = setup();
    let zombie_owner = Address::generate(&fixture.env);
    let safe_owner = Address::generate(&fixture.env);
    mint_collateral(&fixture, &zombie_owner, 25 * UNIT);
    mint_collateral(&fixture, &safe_owner, 600 * UNIT);
    let borrower_operations =
        BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    let zombie = borrower_operations.open_trove(&open_request(
        &zombie_owner,
        25 * UNIT,
        1_000 * UNIT,
        RATE_SCALE * 2 / 100,
        empty_hint(),
    ));
    reset_budget(&fixture);
    let safe = borrower_operations.open_trove(&open_request(
        &safe_owner,
        600 * UNIT,
        1_000 * UNIT,
        RATE_SCALE * 10 / 100,
        OrderingHint {
            previous_id: Some(zombie.id),
            next_id: None,
        },
    ));
    let manager = TroveManagerClient::new(&fixture.env, &fixture.trove_manager);
    let debt_before = manager.latest_trove(&zombie.id).entire_debt;
    let remaining_debt = 50 * UNIT;
    reset_budget(&fixture);
    let redemption = CollateralRegistryClient::new(&fixture.env, &fixture.registry)
        .redeem_collateral(
            &zombie_owner,
            &(debt_before - remaining_debt),
            &RATE_SCALE,
            &1,
        );
    assert_eq!(redemption.redeemed_debt, debt_before - remaining_debt);
    assert_eq!(manager.trove(&zombie.id).status, TroveStatus::Zombie);
    assert_eq!(manager.latest_trove(&zombie.id).entire_debt, remaining_debt);
    assert_eq!(manager.last_zombie_trove(), Some(zombie.id));
    assert_eq!(
        TroveNftClient::new(&fixture.env, &fixture.trove_nft).owner_of(&zombie.id),
        zombie_owner
    );

    set_price(&fixture, 2 * PRICE_SCALE);
    let zombie_latest = manager.latest_trove(&zombie.id);
    assert!(
        protocol_shared::math::collateral_ratio(
            &fixture.env,
            zombie_latest.entire_collateral,
            zombie_latest.entire_debt,
            2 * PRICE_SCALE,
        )
        .unwrap()
            < risk_parameters().minimum_collateral_ratio
    );
    let totals = BranchManagerClient::new(&fixture.env, &fixture.branch_manager)
        .batch_liquidate_troves(
            &Address::generate(&fixture.env),
            &soroban_sdk::vec![&fixture.env, zombie.id],
        );
    assert_eq!(totals.troves_liquidated, 1);
    assert_eq!(
        manager.trove(&zombie.id).status,
        TroveStatus::ClosedByLiquidation
    );
    assert_eq!(manager.last_zombie_trove(), None);
    assert!(TroveNftClient::new(&fixture.env, &fixture.trove_nft)
        .try_owner_of(&zombie.id)
        .is_err());
    assert_eq!(manager.trove(&safe.id).status, TroveStatus::Active);
    assert!(manager.latest_trove(&safe.id).redistributed_debt_gain > 0);
}

#[test]
fn batch_that_would_liquidate_every_trove_reverts_atomically() {
    let fixture = setup();
    let (first_owner, first, second_owner, second) = open_pair(&fixture, 20 * UNIT, 20 * UNIT);
    set_price(&fixture, 50 * PRICE_SCALE);
    let manager = TroveManagerClient::new(&fixture.env, &fixture.trove_manager);
    let active = ActivePoolClient::new(&fixture.env, &fixture.active_pool);
    let active_debt_before = active.debt();
    let active_collateral_before = active.accounted_collateral();

    assert!(
        BranchManagerClient::new(&fixture.env, &fixture.branch_manager)
            .try_batch_liquidate_troves(
                &Address::generate(&fixture.env),
                &soroban_sdk::vec![&fixture.env, first.id, second.id],
            )
            .is_err()
    );
    assert_eq!(manager.active_count(), 2);
    assert_eq!(manager.trove(&first.id).status, TroveStatus::Active);
    assert_eq!(manager.trove(&second.id).status, TroveStatus::Active);
    assert_eq!(active.debt(), active_debt_before);
    assert_eq!(active.accounted_collateral(), active_collateral_before);
    assert_eq!(
        DefaultPoolClient::new(&fixture.env, &fixture.default_pool).debt(),
        0
    );
    let nft = TroveNftClient::new(&fixture.env, &fixture.trove_nft);
    assert_eq!(nft.owner_of(&first.id), first_owner);
    assert_eq!(nft.owner_of(&second.id), second_owner);
}

#[test]
fn liquidation_cannot_remove_the_final_trove_after_shutdown() {
    let fixture = setup();
    let owner = Address::generate(&fixture.env);
    mint_collateral(&fixture, &owner, 20 * UNIT);
    let trove = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations)
        .open_trove(&open_request(
            &owner,
            20 * UNIT,
            1_000 * UNIT,
            RATE_SCALE * 5 / 100,
            empty_hint(),
        ));
    set_price(&fixture, 49 * PRICE_SCALE);
    let branch = BranchManagerClient::new(&fixture.env, &fixture.branch_manager);
    assert!(branch.shutdown() > 0);
    reset_budget(&fixture);

    assert!(branch
        .try_batch_liquidate_troves(
            &Address::generate(&fixture.env),
            &soroban_sdk::vec![&fixture.env, trove.id],
        )
        .is_err());
    let manager = TroveManagerClient::new(&fixture.env, &fixture.trove_manager);
    assert_eq!(manager.active_count(), 1);
    assert_eq!(manager.trove(&trove.id).status, TroveStatus::Active);
    assert_eq!(
        TroveNftClient::new(&fixture.env, &fixture.trove_nft).owner_of(&trove.id),
        owner
    );
}

#[test]
fn redistribution_liquidation_preserves_total_debt_after_interest_accrues() {
    let fixture = setup();
    let (_, safe, _, risky) = open_pair(&fixture, 30 * UNIT, 12 * UNIT);
    fixture
        .env
        .ledger()
        .set_timestamp(fixture.env.ledger().timestamp() + 30 * 24 * 60 * 60);
    let branch = BranchManagerClient::new(&fixture.env, &fixture.branch_manager);
    branch.pause_minting_debt(&fixture.admin);
    set_price(&fixture, 80 * PRICE_SCALE);
    let active = ActivePoolClient::new(&fixture.env, &fixture.active_pool);
    let default = DefaultPoolClient::new(&fixture.env, &fixture.default_pool);
    let manager = TroveManagerClient::new(&fixture.env, &fixture.trove_manager);
    let active_debt_before = active.debt();
    let weighted_before = active.aggregate_debt_state().weighted_debt_sum;
    let risky_latest = manager.latest_trove(&risky.id);

    let totals = branch.batch_liquidate_troves(
        &Address::generate(&fixture.env),
        &soroban_sdk::vec![&fixture.env, risky.id],
    );
    assert_eq!(totals.debt_offset, 0);
    assert_eq!(totals.debt_redistributed, risky_latest.entire_debt);
    assert_eq!(totals.collateral_to_sp, 0);
    assert_eq!(totals.collateral_compensation, 0);
    assert_eq!(
        totals.collateral_redistributed + totals.collateral_surplus,
        risky_latest.entire_collateral
    );
    assert_eq!(active.debt() + default.debt(), active_debt_before);
    assert_eq!(default.debt(), risky_latest.entire_debt);
    assert_eq!(
        weighted_before - active.aggregate_debt_state().weighted_debt_sum,
        risky_latest.trove.debt * risky_latest.trove.annual_interest_rate
    );
    assert_eq!(manager.trove(&safe.id).status, TroveStatus::Active);
    assert!(manager.latest_trove(&safe.id).redistributed_debt_gain > 0);
}

#[test]
fn multi_trove_liquidation_settles_aggregate_interest_once_and_conserves_debt() {
    let fixture = setup();
    let safe_owner = Address::generate(&fixture.env);
    let first_risky_owner = Address::generate(&fixture.env);
    let second_risky_owner = Address::generate(&fixture.env);
    for (owner, collateral) in [
        (&safe_owner, 30 * UNIT),
        (&first_risky_owner, 12 * UNIT),
        (&second_risky_owner, 12 * UNIT),
    ] {
        mint_collateral(&fixture, owner, collateral + 10 * UNIT);
    }
    let borrower_operations =
        BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    let safe = borrower_operations.open_trove(&open_request(
        &safe_owner,
        30 * UNIT,
        1_000 * UNIT,
        RATE_SCALE * 4 / 100,
        empty_hint(),
    ));
    reset_budget(&fixture);
    let first_risky = borrower_operations.open_trove(&open_request(
        &first_risky_owner,
        12 * UNIT,
        1_000 * UNIT,
        RATE_SCALE * 5 / 100,
        OrderingHint {
            previous_id: Some(safe.id),
            next_id: None,
        },
    ));
    reset_budget(&fixture);
    let second_risky = borrower_operations.open_trove(&open_request(
        &second_risky_owner,
        12 * UNIT,
        1_000 * UNIT,
        RATE_SCALE * 6 / 100,
        OrderingHint {
            previous_id: Some(first_risky.id),
            next_id: None,
        },
    ));
    fixture
        .env
        .ledger()
        .set_timestamp(fixture.env.ledger().timestamp() + 30 * 24 * 60 * 60);
    set_price(&fixture, 80 * PRICE_SCALE);

    let manager = TroveManagerClient::new(&fixture.env, &fixture.trove_manager);
    let active = ActivePoolClient::new(&fixture.env, &fixture.active_pool);
    let default = DefaultPoolClient::new(&fixture.env, &fixture.default_pool);
    let first_latest = manager.latest_trove(&first_risky.id);
    let second_latest = manager.latest_trove(&second_risky.id);
    let active_debt_before = active.debt();
    let weighted_before = active.aggregate_debt_state().weighted_debt_sum;
    let removed_weight = first_latest
        .trove
        .debt
        .checked_mul(first_latest.trove.annual_interest_rate)
        .and_then(|value| {
            value.checked_add(
                second_latest
                    .trove
                    .debt
                    .checked_mul(second_latest.trove.annual_interest_rate)?,
            )
        })
        .unwrap();

    let totals = BranchManagerClient::new(&fixture.env, &fixture.branch_manager)
        .batch_liquidate_troves(
            &Address::generate(&fixture.env),
            &soroban_sdk::vec![&fixture.env, first_risky.id, second_risky.id],
        );
    assert_eq!(totals.troves_liquidated, 2);
    assert_eq!(totals.debt_offset, 0);
    assert_eq!(
        totals.debt_redistributed,
        first_latest.entire_debt + second_latest.entire_debt
    );
    assert_eq!(active.debt() + default.debt(), active_debt_before);
    assert_eq!(default.debt(), totals.debt_redistributed);
    assert_eq!(
        active.aggregate_debt_state().weighted_debt_sum,
        weighted_before - removed_weight
    );
    assert_eq!(active.pending_interest(), 0);
    assert_eq!(manager.trove(&safe.id).status, TroveStatus::Active);
}

#[test]
fn batched_trove_liquidation_settles_manager_fee_and_clears_batch_state() {
    let fixture = setup();
    let safe_owner = Address::generate(&fixture.env);
    let risky_owner = Address::generate(&fixture.env);
    let batch_manager = Address::generate(&fixture.env);
    mint_collateral(&fixture, &safe_owner, 40 * UNIT);
    mint_collateral(&fixture, &risky_owner, 22 * UNIT);
    let borrower_operations =
        BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
    borrower_operations.register_batch_manager(
        &batch_manager,
        &(RATE_SCALE / 100),
        &(RATE_SCALE / 10),
        &60,
        &(RATE_SCALE * 5 / 100),
        &(RATE_SCALE / 100),
    );
    reset_budget(&fixture);
    let safe = borrower_operations.open_trove(&open_request(
        &safe_owner,
        30 * UNIT,
        1_000 * UNIT,
        RATE_SCALE * 4 / 100,
        empty_hint(),
    ));
    reset_budget(&fixture);
    let risky = borrower_operations.open_trove(&BorrowerOpenTroveRequest {
        owner: risky_owner,
        collateral_amount: 12 * UNIT,
        borrowed_amount: 1_000 * UNIT,
        annual_interest_rate: RATE_SCALE * 5 / 100,
        maximum_upfront_fee: 100 * UNIT,
        batch_manager: Some(batch_manager.clone()),
        ordering_hint: OrderingHint {
            previous_id: Some(safe.id),
            next_id: None,
        },
    });
    fixture
        .env
        .ledger()
        .set_timestamp(fixture.env.ledger().timestamp() + 30 * 24 * 60 * 60);
    let branch = BranchManagerClient::new(&fixture.env, &fixture.branch_manager);
    branch.pause_minting_debt(&fixture.admin);
    set_price(&fixture, 80 * PRICE_SCALE);

    let manager = TroveManagerClient::new(&fixture.env, &fixture.trove_manager);
    let active = ActivePoolClient::new(&fixture.env, &fixture.active_pool);
    let default = DefaultPoolClient::new(&fixture.env, &fixture.default_pool);
    let star_usd = TokenClient::new(&fixture.env, &fixture.star_usd);
    let latest = manager.latest_trove(&risky.id);
    let batch_before = manager.latest_batch(&batch_manager);
    let active_debt_before = active.debt();
    let manager_balance_before = star_usd.balance(&batch_manager);
    assert!(latest.accrued_batch_management_fee > 0);
    assert_eq!(
        latest.accrued_batch_management_fee,
        batch_before.accrued_management_fee
    );

    let totals = branch.batch_liquidate_troves(
        &Address::generate(&fixture.env),
        &soroban_sdk::vec![&fixture.env, risky.id],
    );
    assert_eq!(totals.troves_liquidated, 1);
    assert_eq!(totals.debt_redistributed, latest.entire_debt);
    assert_eq!(active.debt() + default.debt(), active_debt_before);
    assert_eq!(
        star_usd.balance(&batch_manager) - manager_balance_before,
        batch_before.accrued_management_fee
    );
    let batch_after = manager.latest_batch(&batch_manager);
    assert_eq!(batch_after.batch.recorded_debt, 0);
    assert_eq!(batch_after.batch.total_debt_shares, 0);
    assert_eq!(batch_after.batch.collateral, 0);
    assert_eq!(active.aggregate_debt_state().weighted_batch_fee_sum, 0);
    assert_eq!(manager.trove(&safe.id).status, TroveStatus::Active);
}

#[test]
fn stale_oracle_rejects_liquidation_without_partial_state_changes() {
    let fixture = setup();
    let (_, _, _, target) = open_pair(&fixture, 20 * UNIT, 12 * UNIT);
    let manager = TroveManagerClient::new(&fixture.env, &fixture.trove_manager);
    let active = ActivePoolClient::new(&fixture.env, &fixture.active_pool);
    let max_age = XlmUsdTestOracleClient::new(&fixture.env, &fixture.price_feed).max_age();
    fixture
        .env
        .ledger()
        .set_timestamp(fixture.env.ledger().timestamp() + max_age + 1);
    reset_budget(&fixture);
    assert_eq!(
        XlmUsdTestOracleClient::new(&fixture.env, &fixture.price_feed).try_price(),
        Err(Ok(xlm_usd_test_oracle::Error::StalePrice))
    );
    let aggregate_before = active.aggregate_debt_state();
    let active_debt_before = active.debt();
    let active_collateral_before = active.accounted_collateral();

    assert!(
        BranchManagerClient::new(&fixture.env, &fixture.branch_manager)
            .try_batch_liquidate_troves(
                &Address::generate(&fixture.env),
                &soroban_sdk::vec![&fixture.env, target.id],
            )
            .is_err()
    );
    assert_eq!(manager.active_count(), 2);
    assert_eq!(manager.trove(&target.id).status, TroveStatus::Active);
    assert_eq!(active.debt(), active_debt_before);
    assert_eq!(active.aggregate_debt_state(), aggregate_before);
    assert_eq!(active.accounted_collateral(), active_collateral_before);
    assert_eq!(
        DefaultPoolClient::new(&fixture.env, &fixture.default_pool).debt(),
        0
    );
}
