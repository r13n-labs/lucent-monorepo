//! A failing sub-read stays inside its own field; the lens is stateless and
//! needs no authorization.
use super::fixture::*;
use soroban_sdk::xdr::{LedgerEntryData, LedgerKey, Limits, ScVal, WriteXdr};
use soroban_sdk::{testutils::Address as _, testutils::Ledger, vec, Address};
use xlm_usd_test_oracle::PRICE_SCALE;

use crate::{
    LiquidationTargets, ReadAddress, ReadBool, ReadI128, ReadOptionU32, ReadPriceFetch, ReadU32,
    ReadU64, FAILED_HOST,
};

fn is_failed_with(code_ok: impl Fn(u32) -> bool, value: &ReadU32) -> bool {
    matches!(value, ReadU32::Failed(code) if code_ok(*code))
}

#[test]
fn a_wrong_branch_manager_fails_only_its_own_fields() {
    let f = setup();
    f.open_ascending(2);
    let healthy = f.lens().liquidation_view(&f.liquidation_targets());
    let nowhere = Address::generate(&f.env);
    let view = f.lens().liquidation_view(&LiquidationTargets {
        branch_manager: nowhere,
        ..f.liquidation_targets()
    });

    // Every branch-manager field is a failure, none is a value.
    assert_eq!(view.minimum_collateral_ratio, ReadI128::Failed(FAILED_HOST));
    assert_eq!(view.shutdown_time, ReadU64::Failed(FAILED_HOST));
    assert_eq!(view.shutdown_price, ReadI128::Skipped);
    assert_eq!(view.fetched_price, ReadPriceFetch::Skipped);
    assert_eq!(view.branch_manager_version, ReadU32::Failed(FAILED_HOST));
    assert_eq!(view.bootstrapping, ReadBool::Failed(FAILED_HOST));
    assert_eq!(view.minting_debt_allowed, ReadBool::Failed(FAILED_HOST));
    assert_eq!(view.pause_guardian, ReadAddress::Failed(FAILED_HOST));
    // Everything that does not depend on it is exactly what it was.
    assert_eq!(view.active_count, healthy.active_count);
    assert_eq!(view.last_zombie_trove, healthy.last_zombie_trove);
    assert_eq!(view.trove_manager_version, healthy.trove_manager_version);
    assert_eq!(view.sorted_troves_version, healthy.sorted_troves_version);
    assert_eq!(view.price_feed_version, healthy.price_feed_version);
    assert_eq!(
        view.stability_pool_deposits,
        healthy.stability_pool_deposits
    );
}

#[test]
fn a_contract_without_the_function_fails_that_field_not_the_view() {
    let f = setup();
    // The collateral token contract has none of a trove manager's functions;
    // pass it where a trove manager belongs.
    let view = f.lens().liquidation_view(&LiquidationTargets {
        trove_manager: f.collateral.clone(),
        ..f.liquidation_targets()
    });
    assert!(matches!(view.active_count, ReadU64::Failed(_)));
    assert!(matches!(view.last_zombie_trove, ReadOptionU32::Failed(_)));
    assert!(is_failed_with(|_| true, &view.trove_manager_version));
    // The branch manager's own fields are untouched.
    assert!(matches!(view.shutdown_time, ReadU64::Ok(0)));
    assert!(matches!(view.fetched_price, ReadPriceFetch::Ok(_)));
}

#[test]
fn a_contract_error_keeps_its_code_and_is_not_a_value() {
    let f = setup();
    // The test feed rejects a price older than its max age (30 days).
    f.env.ledger().with_mut(|ledger| {
        ledger.timestamp += 31 * 24 * 60 * 60;
        ledger.sequence_number += 1;
    });
    let direct =
        branch_manager::BranchManagerClient::new(&f.env, &f.branch_manager).try_fetch_price();
    let expected = match direct {
        Err(Ok(error)) => error as u32,
        other => panic!("stale price should be a contract error, got {other:?}"),
    };
    let view = f.lens().liquidation_view(&f.liquidation_targets());
    assert_eq!(view.fetched_price, ReadPriceFetch::Failed(expected));
    assert!(expected < crate::FAILED_DECODE);
    // The rest of the view survives the price failure.
    assert!(matches!(view.minimum_collateral_ratio, ReadI128::Ok(_)));
    assert!(matches!(view.active_count, ReadU64::Ok(0)));
}

#[test]
fn a_wrong_registry_fails_its_fields_and_the_allocation_is_unknown_not_zero() {
    let f = setup();
    f.open_ascending(2);
    let nowhere = Address::generate(&f.env);
    let view = f.lens().redemption_view(
        &nowhere,
        &vec![&f.env, f.redemption_targets()],
        &(100 * UNIT),
        &8,
    );
    assert_eq!(view.registry_version, ReadU32::Failed(FAILED_HOST));
    assert_eq!(view.star_usd, ReadAddress::Failed(FAILED_HOST));
    assert_eq!(view.allocated_debt, ReadI128::Failed(FAILED_HOST));
    let entry = view.branches.get(0).unwrap();
    assert!(matches!(entry.active, ReadBool::Failed(FAILED_HOST)));
    // The branch's own contracts still answer.
    assert!(matches!(entry.state, crate::ReadRedemptionState::Ok(_)));
    assert!(!entry.targets.is_empty());
}

#[test]
fn a_wrong_branch_in_a_redemption_view_does_not_hide_the_others() {
    let f = setup();
    f.open_ascending(1);
    let broken = crate::RedemptionTargets {
        token: Address::generate(&f.env),
        branch_manager: Address::generate(&f.env),
        trove_manager: Address::generate(&f.env),
        sorted_troves: Address::generate(&f.env),
    };
    let view = f.lens().redemption_view(
        &f.registry,
        &vec![&f.env, broken, f.redemption_targets()],
        &(100 * UNIT),
        &8,
    );
    let first = view.branches.get(0).unwrap();
    assert!(matches!(
        first.state,
        crate::ReadRedemptionState::Failed(FAILED_HOST)
    ));
    assert!(matches!(first.walk_end, crate::WalkEnd::Failed(_)));
    let second = view.branches.get(1).unwrap();
    assert!(matches!(second.state, crate::ReadRedemptionState::Ok(_)));
    // One unreadable branch makes the total allocation unknown, never zero.
    assert!(matches!(view.allocated_debt, ReadI128::Failed(_)));
}

#[test]
fn the_lens_needs_no_authorization() {
    let f = setup();
    f.open_ascending(2);
    // Drop the blanket mock: any `require_auth` anywhere in the call would fail.
    f.env.set_auths(&[]);
    let _ = f.lens().liquidation_view(&f.liquidation_targets());
    let _ = f.lens().redemption_view(
        &f.registry,
        &vec![&f.env, f.redemption_targets()],
        &(100 * UNIT),
        &8,
    );
    assert!(f.env.auths().is_empty());
}

#[test]
fn the_lens_holds_no_state_and_adds_no_protocol_state_change() {
    let f = setup();
    f.open_ascending(2);
    f.set_price(90 * PRICE_SCALE);
    // One direct permissionless price fetch settles the feed's own bookkeeping
    // for this ledger, so any further change would be the lens's doing.
    branch_manager::BranchManagerClient::new(&f.env, &f.branch_manager).fetch_price();

    let before = ledger_data(&f.env);
    let _ = f.lens().liquidation_view(&f.liquidation_targets());
    let _ = f.lens().redemption_view(
        &f.registry,
        &vec![&f.env, f.redemption_targets()],
        &(100 * UNIT),
        &8,
    );
    let after = ledger_data(&f.env);
    assert_eq!(before, after);
    // And no entry belongs to the lens itself.
    let lens_address = soroban_sdk::xdr::ScAddress::from(&f.lens);
    for (key, data) in after {
        if let (LedgerKey::ContractData(contract_data), LedgerEntryData::ContractData(entry)) =
            (key, data)
        {
            if contract_data.contract == lens_address {
                // Only the contract instance itself, with empty instance storage.
                assert_eq!(contract_data.key, ScVal::LedgerKeyContractInstance);
                match entry.val {
                    ScVal::ContractInstance(instance) => assert!(instance.storage.is_none()),
                    other => panic!("unexpected lens entry value {other:?}"),
                }
            }
        }
    }
}

/// Every ledger entry's key and data (TTLs excluded), in a stable order.
fn ledger_data(env: &soroban_sdk::Env) -> std::vec::Vec<(LedgerKey, LedgerEntryData)> {
    let snapshot = env.to_ledger_snapshot();
    let mut entries: std::vec::Vec<(LedgerKey, LedgerEntryData)> = snapshot
        .ledger_entries
        .iter()
        .map(|(key, (entry, _ttl))| ((**key).clone(), entry.data.clone()))
        .collect();
    entries.sort_by_key(|(key, _)| key.to_xdr(Limits::none()).unwrap());
    entries
}
