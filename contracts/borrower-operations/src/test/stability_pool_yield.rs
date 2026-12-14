use super::*;

const ONE_YEAR: u64 = 365 * 24 * 60 * 60;
const HONEST_DEPOSIT: i128 = 100 * UNIT;
const LATE_DEPOSIT: i128 = 900 * UNIT;

struct YieldActors {
    whale: Address,
    honest: Address,
    late: Address,
    whale_trove_id: u32,
}

fn setup_yield_source(fixture: &Fixture) -> YieldActors {
    let whale = Address::generate(&fixture.env);
    let honest = Address::generate(&fixture.env);
    let late = Address::generate(&fixture.env);
    mint_collateral(fixture, &whale, 410 * UNIT);
    let trove = BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations)
        .open_trove(&open_request(
            &whale,
            400 * UNIT,
            20_000 * UNIT,
            RATE_SCALE / 10,
            empty_hint(),
        ));
    let star_usd = TokenClient::new(&fixture.env, &fixture.star_usd);
    star_usd.transfer(&whale, MuxedAddress::from(honest.clone()), &HONEST_DEPOSIT);
    star_usd.transfer(&whale, MuxedAddress::from(late.clone()), &LATE_DEPOSIT);
    fixture.env.cost_estimate().budget().reset_unlimited();
    YieldActors {
        whale,
        honest,
        late,
        whale_trove_id: trove.id,
    }
}

fn accrue_one_year(fixture: &Fixture) {
    fixture
        .env
        .ledger()
        .set_timestamp(fixture.env.ledger().timestamp() + ONE_YEAR);
}

fn expected_sp_yield(pending_interest: i128) -> i128 {
    pending_interest * risk_parameters().stability_pool_yield_split / RATE_SCALE
}

fn trigger_zero_time_interest_settlement(fixture: &Fixture, actors: &YieldActors) {
    XlmUsdTestOracleClient::new(&fixture.env, &fixture.price_feed)
        .set_price(&fixture.admin, &(100 * PRICE_SCALE));
    fixture.env.cost_estimate().budget().reset_unlimited();
    BorrowerOperationsClient::new(&fixture.env, &fixture.borrower_operations).adjust_trove(
        &BorrowerAdjustTroveRequest {
            caller: actors.whale.clone(),
            trove_id: actors.whale_trove_id,
            adjustment: Adjustment {
                collateral_deposit: 1,
                collateral_withdrawal: 0,
                debt_increase: 0,
                debt_repayment: 0,
            },
            new_annual_rate: None,
            maximum_upfront_fee: 0,
            ordering_hint: empty_hint(),
        },
    );
    fixture.env.cost_estimate().budget().reset_unlimited();
}

#[test]
fn luc_02_late_depositor_receives_no_pre_entry_yield() {
    let fixture = setup();
    let actors = setup_yield_source(&fixture);
    let pool = StabilityPoolClient::new(&fixture.env, &fixture.stability_pool);
    let active = ActivePoolClient::new(&fixture.env, &fixture.active_pool);

    pool.provide(&actors.honest, &HONEST_DEPOSIT, &false);
    let honest_gain_before = pool.depositor(&actors.honest).yield_gain;
    accrue_one_year(&fixture);
    let pending = active.pending_interest();
    let expected = expected_sp_yield(pending);
    assert!(pending > 0 && expected > 0);

    pool.provide(&actors.late, &LATE_DEPOSIT, &false);

    assert_eq!(active.pending_interest(), 0);
    assert_eq!(pool.depositor(&actors.late).yield_gain, 0);
    let honest_gain = pool.depositor(&actors.honest).yield_gain;
    assert!(honest_gain - honest_gain_before >= expected - UNIT);

    // A later ordinary settlement sees zero pending interest and cannot
    // distribute the checkpointed amount a second time.
    let owed_before = pool.yield_owed();
    trigger_zero_time_interest_settlement(&fixture, &actors);
    assert_eq!(pool.yield_owed(), owed_before);
    assert_eq!(pool.depositor(&actors.late).yield_gain, 0);
    assert_eq!(pool.depositor(&actors.honest).yield_gain, honest_gain);
}

#[test]
fn luc_02_withdrawal_pays_the_full_pre_exit_yield_share() {
    let fixture = setup();
    let actors = setup_yield_source(&fixture);
    let pool = StabilityPoolClient::new(&fixture.env, &fixture.stability_pool);
    let active = ActivePoolClient::new(&fixture.env, &fixture.active_pool);
    pool.provide(&actors.honest, &HONEST_DEPOSIT, &false);
    pool.provide(&actors.late, &LATE_DEPOSIT, &false);
    let honest_gain_before = pool.depositor(&actors.honest).yield_gain;
    accrue_one_year(&fixture);
    let expected = expected_sp_yield(active.pending_interest());

    let star_usd = TokenClient::new(&fixture.env, &fixture.star_usd);
    let balance_before = star_usd.balance(&actors.honest);
    assert_eq!(
        pool.withdraw(&actors.honest, &i128::MAX, &true),
        HONEST_DEPOSIT
    );

    assert_eq!(active.pending_interest(), 0);
    let paid_yield = star_usd.balance(&actors.honest) - balance_before - HONEST_DEPOSIT;
    let expected_honest_share = expected * HONEST_DEPOSIT / (HONEST_DEPOSIT + LATE_DEPOSIT);
    assert!(paid_yield - honest_gain_before >= expected_honest_share - UNIT);
    assert_eq!(pool.depositor(&actors.honest).compounded_deposit, 0);
    assert_eq!(pool.depositor(&actors.honest).yield_gain, 0);
    let expected_late_share = expected - expected_honest_share;
    assert!(pool.depositor(&actors.late).yield_gain >= expected_late_share - UNIT);
}

#[test]
fn luc_02_claim_false_compounds_checkpointed_yield() {
    let fixture = setup();
    let actors = setup_yield_source(&fixture);
    let pool = StabilityPoolClient::new(&fixture.env, &fixture.stability_pool);
    let active = ActivePoolClient::new(&fixture.env, &fixture.active_pool);
    pool.provide(&actors.honest, &HONEST_DEPOSIT, &false);
    let gain_before = pool.depositor(&actors.honest).yield_gain;
    accrue_one_year(&fixture);
    let expected = expected_sp_yield(active.pending_interest());
    let balance_before = TokenClient::new(&fixture.env, &fixture.star_usd).balance(&actors.honest);

    assert_eq!(pool.withdraw(&actors.honest, &0, &false), 0);

    let state = pool.depositor(&actors.honest);
    assert!(state.compounded_deposit - HONEST_DEPOSIT >= gain_before + expected - UNIT);
    assert_eq!(state.yield_gain, 0);
    assert_eq!(
        TokenClient::new(&fixture.env, &fixture.star_usd).balance(&actors.honest),
        balance_before
    );
    assert_eq!(active.pending_interest(), 0);
}

#[test]
fn luc_02_claim_true_pays_checkpointed_yield_before_top_up() {
    let fixture = setup();
    let actors = setup_yield_source(&fixture);
    let pool = StabilityPoolClient::new(&fixture.env, &fixture.stability_pool);
    let active = ActivePoolClient::new(&fixture.env, &fixture.active_pool);
    pool.provide(&actors.honest, &HONEST_DEPOSIT, &false);
    let gain_before = pool.depositor(&actors.honest).yield_gain;
    accrue_one_year(&fixture);
    let expected = expected_sp_yield(active.pending_interest());
    let top_up = UNIT;
    let star_usd = TokenClient::new(&fixture.env, &fixture.star_usd);
    star_usd.transfer(
        &actors.whale,
        MuxedAddress::from(actors.honest.clone()),
        &top_up,
    );
    let balance_before = star_usd.balance(&actors.honest);

    pool.provide(&actors.honest, &top_up, &true);

    let paid_yield = star_usd.balance(&actors.honest) - balance_before + top_up;
    assert!(paid_yield >= gain_before + expected - UNIT);
    assert_eq!(
        pool.depositor(&actors.honest).compounded_deposit,
        HONEST_DEPOSIT + top_up
    );
    assert_eq!(pool.depositor(&actors.honest).yield_gain, 0);
    assert_eq!(active.pending_interest(), 0);
}

#[test]
fn luc_02_yield_pending_crosses_the_minimum_reserve_once() {
    let fixture = setup();
    let actors = setup_yield_source(&fixture);
    let pool = StabilityPoolClient::new(&fixture.env, &fixture.stability_pool);
    let active = ActivePoolClient::new(&fixture.env, &fixture.active_pool);
    let below_reserve = UNIT / 2;
    pool.provide(&actors.honest, &below_reserve, &false);
    assert!(pool.total_deposits() < pool.minimum_reserve());
    accrue_one_year(&fixture);

    assert_eq!(pool.withdraw(&actors.honest, &0, &false), 0);
    assert_eq!(active.pending_interest(), 0);
    let pending = pool.yield_pending();
    assert!(pending > 0);
    assert_eq!(pool.yield_owed(), 0);
    assert_eq!(pool.depositor(&actors.honest).yield_gain, 0);

    pool.provide(&actors.late, &UNIT, &false);
    assert!(pool.total_deposits() >= pool.minimum_reserve());
    assert_eq!(pool.yield_pending(), 0);
    assert_eq!(pool.yield_owed(), pending);
    let gains = pool.depositor(&actors.honest).yield_gain + pool.depositor(&actors.late).yield_gain;
    assert!(gains <= pending);
    assert!(pending - gains <= UNIT);

    let owed_before = pool.yield_owed();
    trigger_zero_time_interest_settlement(&fixture, &actors);
    assert_eq!(pool.yield_owed(), owed_before);
}
