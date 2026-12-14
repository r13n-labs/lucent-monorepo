use super::fixture::*;
use branch_manager::BranchManagerClient;
use collateral_registry::CollateralRegistryClient;
use soroban_sdk::{testutils::Address as _, vec, Address, Vec};
use sorted_troves::SortedTrovesClient;
use trove_manager::TroveManagerClient;

use crate::{
    ReadAddress, ReadAddresses, ReadBool, ReadI128, ReadLatestTrove, ReadOptionU32,
    ReadRedemptionState, ReadU32, RedemptionView, WalkEnd, MAX_TARGETS,
};
use protocol_shared::troves::{TroveStatus, RATE_SCALE};

fn view(f: &Fixture, requested: i128, max_targets: u32) -> RedemptionView {
    f.lens().redemption_view(
        &f.registry,
        &vec![&f.env, f.redemption_targets()],
        &requested,
        &max_targets,
    )
}

/// The redemption order the keeper walks: zombie first, else head; a zombie is
/// followed by the head, everything else by its successor.
fn direct_walk(f: &Fixture, limit: u32) -> (Vec<u32>, WalkEnd) {
    let troves = TroveManagerClient::new(&f.env, &f.trove_manager);
    let sorted = SortedTrovesClient::new(&f.env, &f.sorted_troves);
    let head = sorted.head();
    let mut ids = Vec::new(&f.env);
    let mut current = troves.last_zombie_trove().or(head);
    while let Some(id) = current {
        if ids.len() >= limit {
            return (ids, WalkEnd::Truncated);
        }
        ids.push_back(id);
        current = if troves.latest_trove(&id).trove.status == TroveStatus::Zombie {
            head
        } else {
            sorted.next(&id)
        };
    }
    (ids, WalkEnd::Complete)
}

fn assert_matches_individual_getters(f: &Fixture, requested: i128, max_targets: u32) {
    let lens = view(f, requested, max_targets);
    let registry = CollateralRegistryClient::new(&f.env, &f.registry);
    let branch = BranchManagerClient::new(&f.env, &f.branch_manager);

    assert_eq!(lens.ledger_sequence, f.env.ledger().sequence());
    assert_eq!(lens.registry_version, ReadU32::Ok(registry.version()));
    assert_eq!(lens.star_usd, ReadAddress::Ok(registry.star_usd()));
    assert_eq!(lens.tokens, ReadAddresses::Ok(registry.get_tokens()));
    assert_eq!(lens.base_rate, ReadI128::Ok(registry.base_rate()));
    assert_eq!(
        lens.decayed_base_rate,
        ReadI128::Ok(registry.decayed_base_rate())
    );
    assert_eq!(
        lens.iteration_limit,
        ReadU32::Ok(registry.redemption_iteration_limit())
    );

    assert_eq!(lens.branches.len(), 1);
    let entry = lens.branches.get(0).unwrap();
    let state = branch.redemption_state();
    assert_eq!(entry.token, f.collateral);
    assert_eq!(
        entry.registered,
        crate::ReadBranch::Ok(registry.get_branch(&f.collateral))
    );
    assert_eq!(
        entry.active,
        ReadBool::Ok(registry.is_branch_active(&f.collateral))
    );
    assert_eq!(entry.state, ReadRedemptionState::Ok(state.clone()));
    assert_eq!(
        entry.redemption_price,
        if state.redeemable {
            ReadI128::Ok(branch.redemption_price())
        } else {
            ReadI128::Skipped
        }
    );
    let troves = TroveManagerClient::new(&f.env, &f.trove_manager);
    let sorted = SortedTrovesClient::new(&f.env, &f.sorted_troves);
    assert_eq!(
        entry.last_zombie_trove,
        ReadOptionU32::Ok(troves.last_zombie_trove())
    );
    assert_eq!(entry.head, ReadOptionU32::Ok(sorted.head()));

    let (expected_ids, expected_end) = direct_walk(f, max_targets.min(MAX_TARGETS));
    assert_eq!(entry.walk_end, expected_end);
    assert_eq!(entry.targets.len(), expected_ids.len());
    for (index, id) in expected_ids.iter().enumerate() {
        let target = entry.targets.get(index as u32).unwrap();
        assert_eq!(target.trove_id, id);
        assert_eq!(target.trove, ReadLatestTrove::Ok(troves.latest_trove(&id)));
    }

    // The allocation rule and the rate at the allocated amount.
    let allocated = if requested <= 0 || !state.redeemable || state.total_debt == 0 {
        0
    } else if state.unbacked_debt > 0 {
        requested.min(state.unbacked_debt)
    } else {
        requested
    };
    assert_eq!(lens.allocated_debt, ReadI128::Ok(allocated));
    if allocated > 0 {
        assert_eq!(
            entry.rate_preview,
            ReadI128::Ok(registry.preview_branch_redemption_rate(&f.collateral, &allocated))
        );
    } else {
        assert_eq!(entry.rate_preview, ReadI128::Skipped);
    }
}

#[test]
fn an_empty_branch_has_nothing_to_redeem_and_matches() {
    let f = setup();
    assert_matches_individual_getters(&f, 100 * UNIT, 8);
}

#[test]
fn a_branch_with_troves_matches_at_several_sizes() {
    let f = setup();
    f.open_ascending(5);
    for (requested, max_targets) in [
        (100 * UNIT, 8),
        (2_500 * UNIT, 8),
        (10_000 * UNIT, 3),
        (0, 8),
    ] {
        assert_matches_individual_getters(&f, requested, max_targets);
    }
}

#[test]
fn the_walk_reports_truncation_and_the_hard_cap() {
    let f = setup();
    f.open_ascending(4);
    let truncated = view(&f, 100 * UNIT, 2);
    let entry = truncated.branches.get(0).unwrap();
    assert_eq!(entry.targets.len(), 2);
    assert_eq!(entry.walk_end, WalkEnd::Truncated);
    let complete = view(&f, 100 * UNIT, 4);
    assert_eq!(
        complete.branches.get(0).unwrap().walk_end,
        WalkEnd::Complete
    );
    // A caller asking for more than the cap still gets a bounded, flagged walk.
    assert_eq!(
        view(&f, 100 * UNIT, u32::MAX)
            .branches
            .get(0)
            .unwrap()
            .targets
            .len(),
        4
    );
}

#[test]
fn a_zombie_starts_the_walk_and_hands_over_to_the_head() {
    let f = setup();
    let owner = Address::generate(&f.env);
    let zombie = f
        .open_trove_for(&owner, 25 * UNIT, 1_000 * UNIT, 2, empty_hint())
        .id;
    f.open_trove(
        600 * UNIT,
        1_000 * UNIT,
        10,
        protocol_shared::troves::OrderingHint {
            previous_id: Some(zombie),
            next_id: None,
        },
    );
    let debt = TroveManagerClient::new(&f.env, &f.trove_manager)
        .latest_trove(&zombie)
        .entire_debt;
    CollateralRegistryClient::new(&f.env, &f.registry).redeem_collateral(
        &owner,
        &(debt - 50 * UNIT),
        &RATE_SCALE,
        &1,
    );
    let entry = view(&f, 10 * UNIT, 8).branches.get(0).unwrap();
    assert_eq!(entry.last_zombie_trove, ReadOptionU32::Ok(Some(zombie)));
    assert_eq!(entry.targets.get(0).unwrap().trove_id, zombie);
    assert_matches_individual_getters(&f, 10 * UNIT, 8);
}

#[test]
fn a_branch_below_the_shutdown_ratio_is_not_redeemable_and_is_not_allocated() {
    let f = setup();
    f.open_trove(20 * UNIT, 1_000 * UNIT, 5, empty_hint());
    f.set_price(49 * xlm_usd_test_oracle::PRICE_SCALE);
    let lens = view(&f, 100 * UNIT, 8);
    let entry = lens.branches.get(0).unwrap();
    assert_eq!(lens.allocated_debt, ReadI128::Ok(0));
    assert_eq!(entry.rate_preview, ReadI128::Skipped);
    assert_eq!(entry.redemption_price, ReadI128::Skipped);
}

#[test]
fn too_many_branches_is_a_hard_error() {
    let f = setup();
    let mut many = Vec::new(&f.env);
    for _ in 0..=crate::MAX_BRANCHES {
        many.push_back(f.redemption_targets());
    }
    assert_eq!(
        f.lens().try_redemption_view(&f.registry, &many, &UNIT, &1),
        Err(Ok(crate::Error::TooManyBranches))
    );
}

#[test]
fn the_walk_never_exceeds_the_hard_cap_however_much_is_asked() {
    let f = setup();
    f.open_ascending(MAX_TARGETS + 2);
    let entry = view(&f, 1_000_000 * UNIT, u32::MAX)
        .branches
        .get(0)
        .unwrap();
    assert_eq!(entry.targets.len(), MAX_TARGETS);
    assert_eq!(entry.walk_end, WalkEnd::Truncated);
    assert_matches_individual_getters(&f, 1_000_000 * UNIT, u32::MAX);
}
