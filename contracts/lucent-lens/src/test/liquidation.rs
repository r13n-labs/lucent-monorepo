use super::fixture::*;
use branch_manager::BranchManagerClient;
use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    Address,
};
use sorted_troves::SortedTrovesClient;
use stability_pool::StabilityPoolClient;
use trove_manager::TroveManagerClient;
use xlm_usd_test_oracle::{XlmUsdTestOracleClient, PRICE_SCALE};

use crate::{
    ReadAddress, ReadBool, ReadI128, ReadOptionU32, ReadPriceFetch, ReadU32, ReadU64, LENS_VERSION,
};

/// Every field of the view equals the keeper's individual read.
fn assert_matches_individual_getters(f: &Fixture) {
    let view = f.lens().liquidation_view(&f.liquidation_targets());
    let branch = BranchManagerClient::new(&f.env, &f.branch_manager);
    let troves = TroveManagerClient::new(&f.env, &f.trove_manager);
    let sorted = SortedTrovesClient::new(&f.env, &f.sorted_troves);
    let pool = StabilityPoolClient::new(&f.env, &f.stability_pool);
    let feed = XlmUsdTestOracleClient::new(&f.env, &f.price_feed);

    assert_eq!(view.lens_version, LENS_VERSION);
    assert_eq!(view.ledger_sequence, f.env.ledger().sequence());
    assert_eq!(view.ledger_timestamp, f.env.ledger().timestamp());
    assert_eq!(
        view.minimum_collateral_ratio,
        ReadI128::Ok(branch.risk_parameters().minimum_collateral_ratio)
    );
    let shutdown = branch.shutdown_time();
    assert_eq!(view.shutdown_time, ReadU64::Ok(shutdown));
    if shutdown > 0 {
        assert_eq!(view.fetched_price, ReadPriceFetch::Skipped);
        assert_eq!(view.shutdown_price, ReadI128::Ok(branch.shutdown_price()));
    } else {
        assert_eq!(view.shutdown_price, ReadI128::Skipped);
        assert_eq!(view.fetched_price, ReadPriceFetch::Ok(branch.fetch_price()));
    }
    assert_eq!(view.active_count, ReadU64::Ok(troves.active_count()));
    assert_eq!(
        view.last_zombie_trove,
        ReadOptionU32::Ok(troves.last_zombie_trove())
    );
    assert_eq!(view.branch_manager_version, ReadU32::Ok(branch.version()));
    assert_eq!(view.trove_manager_version, ReadU32::Ok(troves.version()));
    assert_eq!(view.sorted_troves_version, ReadU32::Ok(sorted.version()));
    assert_eq!(view.price_feed_version, ReadU32::Ok(feed.version()));
    assert_eq!(
        view.stability_pool_deposits,
        ReadI128::Ok(pool.total_deposits())
    );
    assert_eq!(view.bootstrapping, ReadBool::Ok(branch.bootstrapping()));
    assert_eq!(
        view.minting_debt_allowed,
        ReadBool::Ok(branch.minting_debt_allowed())
    );
    assert_eq!(
        view.pause_guardian,
        ReadAddress::Ok(branch.pause_guardian())
    );
}

#[test]
fn an_empty_branch_matches_the_individual_getters() {
    let f = setup();
    assert_matches_individual_getters(&f);
}

#[test]
fn a_branch_with_troves_and_a_moved_price_matches() {
    let f = setup();
    f.open_ascending(3);
    assert_matches_individual_getters(&f);
    f.set_price(80 * PRICE_SCALE);
    assert_matches_individual_getters(&f);
    f.env.ledger().with_mut(|ledger| {
        ledger.timestamp += 90 * 24 * 60 * 60;
        ledger.sequence_number += 1_000;
    });
    f.set_price(95 * PRICE_SCALE);
    assert_matches_individual_getters(&f);
}

#[test]
fn a_shut_down_branch_reports_the_frozen_price_and_no_live_fetch() {
    let f = setup();
    f.open_trove(20 * UNIT, 1_000 * UNIT, 5, empty_hint());
    f.set_price(49 * PRICE_SCALE);
    let branch = BranchManagerClient::new(&f.env, &f.branch_manager);
    assert!(branch.shutdown() > 0);
    let view = f.lens().liquidation_view(&f.liquidation_targets());
    assert_eq!(view.fetched_price, ReadPriceFetch::Skipped);
    assert_eq!(view.shutdown_price, ReadI128::Ok(branch.shutdown_price()));
    assert_matches_individual_getters(&f);
}

#[test]
fn a_paused_branch_is_reported_as_paused() {
    let f = setup();
    BranchManagerClient::new(&f.env, &f.branch_manager).pause_minting_debt(&f.admin);
    let view = f.lens().liquidation_view(&f.liquidation_targets());
    assert_eq!(view.minting_debt_allowed, ReadBool::Ok(false));
    assert_matches_individual_getters(&f);
}

#[test]
fn a_zombie_trove_is_reported() {
    let f = setup();
    let redeemer = Address::generate(&f.env);
    let first = f
        .open_trove_for(&redeemer, 25 * UNIT, 1_000 * UNIT, 2, empty_hint())
        .id;
    f.open_trove(
        600 * UNIT,
        1_000 * UNIT,
        10,
        protocol_shared::troves::OrderingHint {
            previous_id: Some(first),
            next_id: None,
        },
    );
    // Redeem all but a sliver of the first trove: it stays open as a zombie.
    let troves = TroveManagerClient::new(&f.env, &f.trove_manager);
    let debt = troves.latest_trove(&first).entire_debt;
    collateral_registry::CollateralRegistryClient::new(&f.env, &f.registry).redeem_collateral(
        &redeemer,
        &(debt - 50 * UNIT),
        &protocol_shared::troves::RATE_SCALE,
        &1,
    );
    let view = f.lens().liquidation_view(&f.liquidation_targets());
    assert_eq!(view.last_zombie_trove, ReadOptionU32::Ok(Some(first)));
    assert_matches_individual_getters(&f);
}
