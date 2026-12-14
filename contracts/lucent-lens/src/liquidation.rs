//! The liquidation keeper's per-ledger policy and price view of one branch.
use soroban_sdk::{contracttype, Address, Env};

use crate::{
    interfaces::{
        BranchManagerView, PriceFeedVersionView, SortedTrovesView, StabilityPoolView,
        TroveManagerView,
    },
    reads::{
        outcome, Outcome, ReadAddress, ReadBool, ReadI128, ReadOptionU32, ReadPriceFetch, ReadU32,
        ReadU64,
    },
};

/// The contract addresses of one branch that the view reads. They are
/// arguments, not lens state: see the crate documentation.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LiquidationTargets {
    pub branch_manager: Address,
    pub trove_manager: Address,
    pub sorted_troves: Address,
    pub price_feed: Address,
    pub stability_pool: Address,
}

/// One branch at one ledger, field for field what the keeper reads one call
/// at a time. Every protocol-derived field is an independent per-field result.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LiquidationView {
    /// The lens's own version (see `LENS_VERSION`).
    pub lens_version: u32,
    /// The ledger the view was computed against, as the host reports it.
    pub ledger_sequence: u32,
    pub ledger_timestamp: u64,
    pub minimum_collateral_ratio: ReadI128,
    pub shutdown_time: ReadU64,
    /// Read only when `shutdown_time` read as non-zero: the frozen price.
    pub shutdown_price: ReadI128,
    /// Read only when `shutdown_time` read as zero: the live price fetch.
    pub fetched_price: ReadPriceFetch,
    pub active_count: ReadU64,
    pub last_zombie_trove: ReadOptionU32,
    pub branch_manager_version: ReadU32,
    pub trove_manager_version: ReadU32,
    pub sorted_troves_version: ReadU32,
    pub price_feed_version: ReadU32,
    pub stability_pool_deposits: ReadI128,
    pub bootstrapping: ReadBool,
    pub minting_debt_allowed: ReadBool,
    pub pause_guardian: ReadAddress,
}

pub fn view(env: &Env, targets: &LiquidationTargets) -> LiquidationView {
    let branch = BranchManagerView::new(env, &targets.branch_manager);
    let troves = TroveManagerView::new(env, &targets.trove_manager);
    let sorted = SortedTrovesView::new(env, &targets.sorted_troves);
    let feed = PriceFeedVersionView::new(env, &targets.price_feed);
    let pool = StabilityPoolView::new(env, &targets.stability_pool);

    let minimum_collateral_ratio: Outcome<i128> =
        outcome(branch.try_risk_parameters()).map(|risk| risk.minimum_collateral_ratio);
    let shutdown_time = outcome(branch.try_shutdown_time());
    // The same branch the keeper takes: a frozen price after shutdown, a live
    // fetch before it. A failed `shutdown_time` selects neither, and the
    // keeper treats the whole view as unusable.
    let (shutdown_price, fetched_price) = match &shutdown_time {
        Ok(0) => (
            ReadI128::Skipped,
            ReadPriceFetch::from(outcome(branch.try_fetch_price())),
        ),
        Ok(_) => (
            ReadI128::from(outcome(branch.try_shutdown_price())),
            ReadPriceFetch::Skipped,
        ),
        Err(_) => (ReadI128::Skipped, ReadPriceFetch::Skipped),
    };

    LiquidationView {
        lens_version: crate::LENS_VERSION,
        ledger_sequence: env.ledger().sequence(),
        ledger_timestamp: env.ledger().timestamp(),
        minimum_collateral_ratio: minimum_collateral_ratio.into(),
        shutdown_time: shutdown_time.into(),
        shutdown_price,
        fetched_price,
        active_count: outcome(troves.try_active_count()).into(),
        last_zombie_trove: outcome(troves.try_last_zombie_trove()).into(),
        branch_manager_version: outcome(branch.try_version()).into(),
        trove_manager_version: outcome(troves.try_version()).into(),
        sorted_troves_version: outcome(sorted.try_version()).into(),
        price_feed_version: outcome(feed.try_version()).into(),
        stability_pool_deposits: outcome(pool.try_total_deposits()).into(),
        bootstrapping: outcome(branch.try_bootstrapping()).into(),
        minting_debt_allowed: outcome(branch.try_minting_debt_allowed()).into(),
        pause_guardian: outcome(branch.try_pause_guardian()).into(),
    }
}
