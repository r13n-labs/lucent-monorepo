use super::*;

extern crate std;

struct SeededRng(u64);

impl SeededRng {
    fn next(&mut self) -> u64 {
        let mut value = self.0;
        value ^= value << 13;
        value ^= value >> 7;
        value ^= value << 17;
        self.0 = value;
        value
    }

    fn amount(&mut self, minimum: i128, span: u64) -> i128 {
        minimum + i128::from(self.next() % span)
    }

    fn flag(&mut self) -> bool {
        self.next() & 1 == 1
    }
}

fn reset_budget(fixture: &Fixture) {
    fixture.env.cost_estimate().budget().reset_unlimited();
}

fn assert_stability_pool_solvency(fixture: &Fixture, depositors: &[Address]) {
    let pool = StabilityPoolClient::new(&fixture.env, &fixture.stability_pool);
    let star_usd = TokenClient::new(&fixture.env, &fixture.star_usd);
    let collateral = TokenClient::new(&fixture.env, &fixture.collateral);
    let mut compounded = 0_i128;
    let mut collateral_claims = 0_i128;
    let mut yield_claims = 0_i128;

    for depositor in depositors {
        let state = pool.depositor(depositor);
        assert!(state.compounded_deposit >= 0);
        assert!(state.collateral_gain >= 0);
        assert!(state.stashed_collateral >= 0);
        assert!(state.yield_gain >= 0);
        compounded = compounded.checked_add(state.compounded_deposit).unwrap();
        collateral_claims = collateral_claims
            .checked_add(state.collateral_gain)
            .unwrap()
            .checked_add(state.stashed_collateral)
            .unwrap();
        yield_claims = yield_claims.checked_add(state.yield_gain).unwrap();
    }

    let total_deposits = pool.total_deposits();
    let collateral_balance = pool.collateral_balance();
    let yield_owed = pool.yield_owed();
    let dust = i128::try_from(depositors.len()).unwrap() * 4;
    assert!(
        compounded <= total_deposits,
        "Stability Pool deposit insolvency"
    );
    assert!(
        total_deposits - compounded <= dust,
        "unclaimable Stability Pool deposit exceeds rounding bound"
    );
    assert!(
        collateral_claims <= collateral_balance,
        "Stability Pool collateral insolvency"
    );
    assert!(
        collateral_balance - collateral_claims <= dust,
        "unclaimable Stability Pool collateral exceeds rounding bound"
    );
    assert!(
        yield_claims <= yield_owed,
        "Stability Pool yield insolvency"
    );
    assert!(
        yield_owed - yield_claims <= dust,
        "unclaimable Stability Pool yield exceeds rounding bound"
    );
    assert_eq!(
        star_usd.balance(&fixture.stability_pool),
        total_deposits + yield_owed + pool.yield_pending()
    );
    assert_eq!(
        collateral.balance(&fixture.stability_pool),
        collateral_balance
    );
}

fn assert_branch_accounting(fixture: &Fixture, trove_ids: &[u32]) {
    let active_pool = ActivePoolClient::new(&fixture.env, &fixture.active_pool);
    let default_pool = DefaultPoolClient::new(&fixture.env, &fixture.default_pool);
    let manager = TroveManagerClient::new(&fixture.env, &fixture.trove_manager);
    let branch = BranchManagerClient::new(&fixture.env, &fixture.branch_manager);
    let sorted = SortedTrovesClient::new(&fixture.env, &fixture.sorted_troves);
    let collateral = TokenClient::new(&fixture.env, &fixture.collateral);
    let mut live_count = 0_u64;
    let mut sorted_count = 0_u64;
    let mut live_collateral = 0_i128;
    let mut live_debt = 0_i128;

    for trove_id in trove_ids {
        let trove = manager.trove(trove_id);
        if matches!(trove.status, TroveStatus::Active | TroveStatus::Zombie) {
            live_count += 1;
            let latest = manager.latest_trove(trove_id);
            live_collateral = live_collateral
                .checked_add(latest.entire_collateral)
                .unwrap();
            live_debt = live_debt.checked_add(latest.entire_debt).unwrap();
            assert!(
                TroveNftClient::new(&fixture.env, &fixture.trove_nft)
                    .try_owner_of(trove_id)
                    .is_ok(),
                "live trove must retain its ownership token"
            );
            assert_eq!(
                sorted.contains(trove_id),
                trove.status == TroveStatus::Active
            );
            if trove.status == TroveStatus::Active {
                sorted_count += 1;
            }
        } else {
            assert!(!sorted.contains(trove_id));
            assert!(TroveNftClient::new(&fixture.env, &fixture.trove_nft)
                .try_owner_of(trove_id)
                .is_err());
        }
    }

    let accounted_active = active_pool.accounted_collateral();
    let accounted_default = default_pool.accounted_collateral();
    assert_eq!(manager.active_count(), live_count);
    assert_eq!(sorted.size(), sorted_count);
    assert_eq!(accounted_active + accounted_default, live_collateral);
    assert_eq!(active_pool.debt() + default_pool.debt(), live_debt);
    assert_eq!(branch.total_debt(), live_debt);
    assert_eq!(collateral.balance(&fixture.active_pool), accounted_active);
    assert_eq!(collateral.balance(&fixture.default_pool), accounted_default);
}

#[test]
fn seeded_stability_pool_sequences_keep_all_funds_claimable() {
    // Fixed seeds make every failure reproducible. Adding a seed here is the
    // Soroban equivalent of anchoring a failing Ebisu invariant trace.
    for seed in [
        0x4c55_4345_4e54_u64,
        0x5354_4142_494c_u64,
        0x4542_4953_5501_u64,
    ] {
        let fixture = setup();
        let mut rng = SeededRng(seed);
        let depositors: std::vec::Vec<Address> =
            (0..4).map(|_| Address::generate(&fixture.env)).collect();
        let risky_owners: std::vec::Vec<Address> =
            (0..2).map(|_| Address::generate(&fixture.env)).collect();
        for owner in depositors.iter() {
            mint_collateral(&fixture, owner, 30 * UNIT);
        }
        for owner in risky_owners.iter() {
            mint_collateral(&fixture, owner, 12 * UNIT);
        }

        let bo = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations);
        let mut previous = None;
        let mut trove_ids = std::vec::Vec::new();
        for (index, owner) in depositors.iter().enumerate() {
            reset_budget(&fixture);
            let trove = bo.open_trove(&open_request(
                owner,
                30 * UNIT,
                1_000 * UNIT,
                RATE_SCALE * i128::try_from(index + 2).unwrap() / 100,
                OrderingHint {
                    previous_id: previous,
                    next_id: None,
                },
            ));
            previous = Some(trove.id);
            trove_ids.push(trove.id);
        }
        let mut risky_ids = std::vec::Vec::new();
        for (index, owner) in risky_owners.iter().enumerate() {
            reset_budget(&fixture);
            let trove = bo.open_trove(&open_request(
                owner,
                12 * UNIT,
                1_000 * UNIT,
                RATE_SCALE * i128::try_from(index + 7).unwrap() / 100,
                OrderingHint {
                    previous_id: previous,
                    next_id: None,
                },
            ));
            previous = Some(trove.id);
            risky_ids.push(trove.id);
            trove_ids.push(trove.id);
        }

        let pool = StabilityPoolClient::new(&fixture.env, &fixture.stability_pool);
        let star_usd = TokenClient::new(&fixture.env, &fixture.star_usd);
        for depositor in depositors.iter() {
            let amount = rng.amount(650 * UNIT, 201 * u64::try_from(UNIT).unwrap());
            reset_budget(&fixture);
            pool.provide(depositor, &amount, &rng.flag());
            assert_stability_pool_solvency(&fixture, &depositors);
        }

        for depositor in depositors.iter() {
            let amount = rng.amount(1, 25 * u64::try_from(UNIT).unwrap());
            reset_budget(&fixture);
            pool.withdraw(depositor, &amount, &rng.flag());
            assert_stability_pool_solvency(&fixture, &depositors);
        }

        XlmUsdTestOracleClient::new(&fixture.env, &fixture.price_feed)
            .set_price(&fixture.admin, &(80 * PRICE_SCALE));
        let branch = BranchManagerClient::new(&fixture.env, &fixture.branch_manager);
        reset_budget(&fixture);
        branch.batch_liquidate_troves(
            &Address::generate(&fixture.env),
            &soroban_sdk::vec![&fixture.env, risky_ids[0]],
        );
        assert_stability_pool_solvency(&fixture, &depositors);
        assert_branch_accounting(&fixture, &trove_ids);

        for depositor in depositors.iter() {
            let available = star_usd.balance(depositor);
            if available > 0 {
                let amount =
                    core::cmp::min(available, rng.amount(1, 75 * u64::try_from(UNIT).unwrap()));
                reset_budget(&fixture);
                pool.provide(depositor, &amount, &rng.flag());
                assert_stability_pool_solvency(&fixture, &depositors);
            }
        }

        reset_budget(&fixture);
        branch.batch_liquidate_troves(
            &Address::generate(&fixture.env),
            &soroban_sdk::vec![&fixture.env, risky_ids[1]],
        );
        assert_stability_pool_solvency(&fixture, &depositors);
        assert_branch_accounting(&fixture, &trove_ids);

        for depositor in depositors.iter() {
            reset_budget(&fixture);
            pool.withdraw(depositor, &i128::MAX, &rng.flag());
            let state = pool.depositor(depositor);
            if state.stashed_collateral > 0 {
                reset_budget(&fixture);
                pool.claim_collateral(depositor);
            }
            assert_stability_pool_solvency(&fixture, &depositors);
        }
        assert!(pool.total_deposits() <= i128::try_from(depositors.len()).unwrap() * 4);
        assert!(pool.collateral_balance() <= i128::try_from(depositors.len()).unwrap() * 4);
        assert_branch_accounting(&fixture, &trove_ids);
    }
}
